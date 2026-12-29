'use strict';

const fs = require('fs');

// Writes a file. An error names the file: Node leaves the name out when the disk is full.
function writeFile(file, data) {
    try { fs.writeFileSync(file, data); }
    catch (err) {
        if (err.path) throw err;
        throw Object.assign(new Error(`${err.message} '${file}'`, { cause: err }), { code: err.code, syscall: err.syscall, path: file });
    }
}

module.exports = { writeFile };
