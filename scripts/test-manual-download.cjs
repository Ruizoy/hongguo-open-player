const assert=require('node:assert/strict');
const {manualDownloadUrl,availableRelease}=require('../src/native/app-update');
const data={version:'2.0.9',setupMirrors:['https://rui.lxi.be/hongguo/2.0.9/hongguo-open-player-setup-2.0.9.exe'],mirrors:['https://rui.lxi.be/hongguo/2.0.9/x.zip']};
assert.equal(manualDownloadUrl(data),'https://rui.lxi.be/hongguo/2.0.9/hongguo-open-player-setup-2.0.9.exe');
assert.equal(manualDownloadUrl({version:'2.0.8'}),'https://rui.lxi.be/hongguo/2.0.8/hongguo-open-player-setup-2.0.8.exe');
assert.ok(!manualDownloadUrl({setupMirrors:['https://rui.lxi.be/hongguo/latest.json'],version:'2.0.9'}).endsWith('latest.json'));
assert.equal(availableRelease({tag_name:'v2.0.9',...data},'2.0.8').url,data.setupMirrors[0]);
console.log('PASS manual download setup direct link');
