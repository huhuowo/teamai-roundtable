import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { saveContextSnapshot, loadContextSnapshot } from '../context-snapshot.mjs';
const dir = await mkdtemp(path.join(tmpdir(), 'ctx-snap-'));
const ok = (name, cond, extra = '') => console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' | ' + extra : ''}`);

const a = Buffer.from('第一份\r\nline2\n', 'utf8');
const b = Buffer.from('第二份\nno newline at end', 'utf8');
const files1 = [
  { relativePath: 'docs/a.txt', bytes: a },
  { relativePath: 'other/a.txt', bytes: b },
];
const saved1 = await saveContextSnapshot(dir, files1);
const saved2 = await saveContextSnapshot(dir, [...files1].reverse());
ok('order-independent hash', saved1.bundleHash === saved2.bundleHash);
ok('manifest sorted', saved1.manifest.map(x => x.relativePath).join(',') === 'docs/a.txt,other/a.txt');

const loaded = await loadContextSnapshot(dir, saved1);
ok('roundtrip bytes', loaded[0].bytes.equals(a) && loaded[1].bytes.equals(b));
ok('snapshot file exists', (await readFile(path.join(dir, saved1.snapshotId + '.json'), 'utf8')).length > 0);

// source deletion is irrelevant: snapshot is self-contained
await rm(path.join(dir, 'docs'), { recursive: true, force: true });
const loadedAfterDelete = await loadContextSnapshot(dir, saved1);
ok('load after source delete', loadedAfterDelete[0].bytes.equals(a));

// tamper
const snapPath = path.join(dir, saved1.snapshotId + '.json');
const raw = JSON.parse(await readFile(snapPath, 'utf8'));
raw.entries[0].contentBase64 = Buffer.from('tampered').toString('base64');
await writeFile(snapPath, JSON.stringify(raw));
let tamperRejected = false;
try { await loadContextSnapshot(dir, saved1); } catch { tamperRejected = true; }
ok('tamper rejected', tamperRejected);

// validation cases
for (const bad of ['../x', '/abs', 'a\\b', 'a//b', 'C' + ':/x', 'a/./b', 'a/../b', 'a ', 'a.']) {
  let rejected = false;
  try { await saveContextSnapshot(dir, [{ relativePath: bad, bytes: Buffer.from('x') }]); } catch { rejected = true; }
  ok(`reject path ${JSON.stringify(bad)}`, rejected);
}
let dupRejected = false;
try { await saveContextSnapshot(dir, [
  { relativePath: 'A.txt', bytes: Buffer.from('1') },
  { relativePath: 'a.txt', bytes: Buffer.from('2') },
]); } catch { dupRejected = true; }
ok('reject case-insensitive duplicate', dupRejected);

// concurrency: same payload, many writers
const same = [{ relativePath: 'same.txt', bytes: Buffer.from('same') }];
const results = await Promise.allSettled(Array.from({ length: 12 }, () => saveContextSnapshot(dir, same)));
ok('concurrent save all ok', results.every(r => r.status === 'fulfilled'), results.map(r => r.status).join(','));

// concurrent different payloads
const diff = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => saveContextSnapshot(dir, [{ relativePath: `f${i}.txt`, bytes: Buffer.from(`v${i}`) }])));
ok('concurrent distinct all ok', diff.every(r => r.status === 'fulfilled'), diff.map(r => r.status).join(','));

// size and count limits
let tooMany = false;
try { await saveContextSnapshot(dir, Array.from({ length: 21 }, (_, i) => ({ relativePath: `f${i}.txt`, bytes: Buffer.from('x') }))); } catch { tooMany = true; }
ok('reject >20 files', tooMany);
let tooBig = false;
try { await saveContextSnapshot(dir, [{ relativePath: 'big.txt', bytes: Buffer.alloc(256 * 1024 + 1, 0x61) }]); } catch { tooBig = true; }
ok('reject >256KiB', tooBig);

// reference tamper
let refRejected = false;
try { await loadContextSnapshot(dir, { ...saved1, bundleHash: '0'.repeat(64), snapshotId: '0'.repeat(64) }); } catch { refRejected = true; }
ok('reject bad reference', refRejected);

console.log('DIR', dir);
