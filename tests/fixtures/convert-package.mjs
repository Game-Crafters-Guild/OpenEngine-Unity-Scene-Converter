// Converts one scene of an extracted package under tests/fixtures through the command line, as a user does.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const kHere = path.dirname(fileURLToPath(import.meta.url));

// The exit code, the report lines `kind: detail`, the report entries of the summary, the lines of each entity by its name, and the materials by their names.
// `prepare(project)` runs first. With a list of scenes, one run converts them all, and the result is that of the last one.
export function convertPackage(name, scene, prepare = () => {}) {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
    try {
        prepare(project);
        const run = spawnSync(process.execPath, [path.join(kHere, '..', '..', 'src', 'convert.js'), '--pkg', path.join(kHere, name),
            ...[scene].flat().flatMap(name => ['--scene', name]), '--project', project, '--png', '--json'], { encoding: 'utf8' });
        if (run.status !== 0) return { status: run.status, stderr: run.stderr, report: [], entries: [], entities: new Map() };
        const record = JSON.parse(run.stdout.trim().split('\n').at(-1)).scenes.at(-1);
        const entities = new Map(fs.readFileSync(record.output, 'utf8').split('[entity ').slice(1)
            .map(block => [/Name\.value = "(.*)"/.exec(block)[1], block]));
        const folder = path.join(project, 'assets', 'Materials_Unity');
        const materials = new Map((fs.existsSync(folder) ? fs.readdirSync(folder) : []).filter(file => file.endsWith('.material'))
            .map(file => JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8'))).map(material => [material.materialName, material]));
        return { status: 0, stderr: run.stderr, report: record.dropped.map(d => `${d.kind}: ${d.detail}`), entries: record.dropped, entities, materials };
    } finally {
        fs.rmSync(project, { recursive: true, force: true });
    }
}
