// Offline checks only. No access to a Premiere project or provider account.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let scripts = 0;
for (const dir of ['client', 'client/lib', 'client/mcp', 'client/enhance', 'host', 'dev']) {
  for (const name of fs.readdirSync(path.join(root, dir))) {
    if (!/\.jsx?$/.test(name)) continue;
    const file = dir + '/' + name;
    new vm.Script(read(file), {filename: file});
    scripts++;
  }
}
const html = read('client/index.html');
const manifest = read('CSXS/manifest.xml');
const version = manifest.match(/ExtensionBundleVersion="([\d.]+)"/)[1];
assert(read('client/main.js').includes('version: "' + version + '"'));
assert(read('client/lib/shell.js').includes('VERSION = "' + version + '"'));
assert(read('client/main.js').includes('sce_placeEnhanced'));
for (const [, file] of manifest.matchAll(/>\.\/([^<]+)</g)) assert(fs.existsSync(path.join(root, file)), file);
for (const [, file] of html.matchAll(/(?:src|href)="([^"#]+)"/g)) {
  if (!/^(?:https?:|data:)/.test(file)) assert(fs.existsSync(path.join(root,'client',file)), file);
}
const cap = require('../client/lib/captions.js');
const rough = require('../client/lib/roughcut.js');
const samples = [
  { start: 0.125, end: 1.5, text: 'First cut\nPremier montage' },
  { start: 1.75, end: 3.2, text: 'عسلامة' }
];
assert.deepEqual(cap.parseSrt(cap._internal.buildSrt(samples)), samples);
assert.equal(cap.spokenLanguage('je suis dans la rue et il est avec nous'.split(' ')), 'fr');
assert.equal(cap.spokenLanguage('the camera is on and we are in the room'.split(' ')), 'en');
assert.deepEqual(cap.captionPlan('fren', 'fr'),{source:'fr',translateTo:'en',bilingual:true});
assert.equal(cap.captionPlan('fr','fr').translateTo, null);
const ranges = [{inFrame: 30, outFrame: 60}, {inFrame: 120, outFrame: 180}];
assert.deepEqual([0.5,1.5,2,4.5,8].map(t => rough._internal.mapTime(t,ranges,30)), [0.5,1,1,3,5]);
console.log('Sadek Editor ' + version + ' passed. ' + scripts + ' scripts parsed. Manifest, assets, captions and cut timing checked.');
