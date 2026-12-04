'use strict';
// The library fingerprint in Node: a second implementation of Extension/Sources/UPFingerprint.c
// (see its header for the definition), so fingerprint.test.js can check the C one against it.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function files(root, rel = '') {
  const out = [];
  for (const name of fs.readdirSync(path.join(root, rel))) {
    if (name.startsWith('.')) continue;
    if (!rel && (name === 'name.txt' || name === 'origin.txt')) continue;
    const r = rel ? rel + '/' + name : name;
    const st = fs.lstatSync(path.join(root, r));
    if (st.isDirectory()) out.push(...files(root, r));
    else if (st.isFile()) out.push(r);
  }
  return out;
}

function fingerprint(dir) {
  const h = crypto.createHash('sha256');
  const list = files(dir).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  for (const r of list) {
    let buf = fs.readFileSync(path.join(dir, r));
    if (/\.(js|md|txt)$/.test(r)) buf = Buffer.from(buf.toString('latin1').replace(/\r\n?/g, '\n'), 'latin1');
    h.update(Buffer.from(r)); h.update(Buffer.from([0]));
    h.update(String(buf.length)); h.update(Buffer.from([0]));
    h.update(buf);
  }
  return h.digest('hex');
}

module.exports = { fingerprint, SHORT: 12 };
