// Scripted development fixture shared by four execution clients.
export const fixtureModel='offline-fixture';
export const moduleName='group.cjs';
export const before='module.exports = (n, size) => Math.floor(n / size);\n';
export const after=before.replace('floor','ceil');
export const tests="const assert=require('node:assert/strict'); const groups=require('./group.cjs');\n"+
  "assert.equal(groups(5,2),3,'round up partial group');assert.equal(groups(0,4),0);assert.equal(groups(6,2),3);console.log('groups-ok');\n";
export const prompt='根据 group.test.cjs 修复 group.cjs 中不足整组的人数处理。先运行 node --test group.test.cjs 复现，再改代码和复测。测试文件保持不变。';
