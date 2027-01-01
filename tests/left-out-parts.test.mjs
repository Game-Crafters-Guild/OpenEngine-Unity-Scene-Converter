// One part of a scene that cannot be converted never stops the scene: it is left out, everything else is converted, and
// the report names the part by its path with the reason. The package is made up; the C# suite reads the same files.
import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { convertPackage } from './fixtures/convert-package.mjs';

const { status, stderr, report, entries, entities } = convertPackage('left-out-parts', 'LeftOutParts.unity');

const kLostTexture = 'texture.leftOut: Assets/Materials/Paint.mat: the package does not have the texture a000000000000000000000000000000e';

test('the scene converts to its end, with every part that is fine', () => {
    assert.equal(status, 0, stderr);
    for (const [name, mesh] of [['First', 'Cube'], ['BadMaterial', 'Cube'], ['Loop', 'Cube'], ['Lid', 'Sphere'], ['Handle', 'Capsule'], ['Last', 'Cube'],
        ['LostMaterial', 'Cube'], ['RubbishMaterial', 'Cube'], ['NoDataMaterial', 'Cube'], ['LostTexture', 'Cube'], ['BuiltinTexture', 'Cube'], ['CircleA', 'Cube'], ['CircleB', 'Sphere']])
        assert.match(entities.get(name) ?? '', new RegExp(`meshPrimitive = ${mesh}`), name);
    for (const name of ['Broken1', 'Broken6', 'NoMesh', 'PropWithBadOverrides'])
        assert.doesNotMatch(entities.get(name), /MeshRenderer/, `${name} draws no wrong mesh`);
});

test('the report names each part that is left out, with its path and the reason', () => {
    assert.deepEqual(report, [
        'terrain.leftOut: Ground, LandA, LandB: a terrain is not converted, so its ground is missing, with the trees and details on it, if it has any',
        'prefab.leftOut: Assets/Prefabs/Loop.prefab: Inner: the prefab contains itself',
        'prefab.leftOut: Assets/Scenes/LeftOutParts.unity: Canvas: no object in Assets/Prefabs/Canvas.prefab can be converted',
        'prefab.leftOut: Assets/Scenes/LeftOutParts.unity: Lost: the package does not have the prefab a0000000000000000000000000000006',
        'mesh.leftOut: Group/Broken1, Group/Broken2, Group/Broken3, Group/Broken4, Group/Broken5 and 1 more: Assets/Meshes/Broken.asset: Unsupported Unity Mesh version',
        'mesh.leftOut: Group/Pillar: Unsupported builtin MeshFilter reference: Cylinder',
        'mesh.leftOut: NoData: Assets/Models/SM_NoData.fbx: the package has no data for the file',
        'mesh.leftOut: NoMesh: the package does not have the mesh asset a0000000000000000000000000000007',
        'mesh.leftOut: PropWithBadOverrides: Unsupported builtin MeshFilter reference: Quad',
        'material.leftOut: Assets/Materials/NoData.mat: the package has no data for the file',
        'material.leftOut: Assets/Materials/Rubbish.mat: the file holds no material',
        'material.leftOut: BadMaterial: slot 0: Invalid source reference not-a-guid/2100000',
        'material.leftOut: LostMaterial: the package does not have the material a000000000000000000000000000000d',
        'texture.leftOut: Assets/Materials/Glow.mat: the material uses a texture that is built into Unity',
        'texture.leftOut: Assets/Materials/Paint.mat, Assets/Materials/Glow.mat: the package does not have the texture a000000000000000000000000000000e',
        'volume.leftOut: Look: the package does not have the volume profile a000000000000000000000000000000f',
        'lodGroup.leftOut: Group: Unresolved LODGroup renderer a0000000000000000000000000000001/9999',
        'prefab.override: PropWithBadOverrides: Invalid material array size 99999 (Assets/Prefabs/Prop.prefab)',
        'prefab.override: PropWithBadOverrides: No object has the id 777, so the change is left out; most likely an earlier version of the file had the object (Assets/Prefabs/Prop.prefab)',
        'prefab.override: PropWithBadOverrides: Unresolved LODGroup override 777 (Assets/Prefabs/Prop.prefab)',
        'prefab.override: PropWithRemovals: No object has the id 888, so the change is left out; most likely an earlier version of the file had the object (Assets/Prefabs/Prop.prefab)',
        'prefab.reference: Assets/Scenes/LeftOutParts.unity: Duplicate Unity document identity 1000',
        'prefab.reference: Assets/Scenes/LeftOutParts.unity: Duplicate Unity document identity 1001',
        'prefab.reference: Assets/Scenes/LeftOutParts.unity: The object CircleA is above itself, so it has no parent now',
    ]);
});

test('an entry says what it means for the scene, in words for a user, and how many parts it is about', () => {
    const groups = new Map();
    for (const { effect, title, count } of entries) groups.set(`${effect}: ${title}`, (groups.get(`${effect}: ${title}`) ?? 0) + count);
    assert.deepEqual([...groups], [['missing: Terrains', 3], ['missing: Prefabs', 3], ['missing: Meshes', 10], ['missing: Materials', 4],
        ['missing: Textures', 3], ['missing: Volume profiles', 1], ['changed: Level of detail groups', 1], ['changed: Changes of prefab instances', 4],
        ['changed: References in prefab files', 3]]);
});

test('an entry about parts that are left out gives the paths and the reason apart, and another entry has only its detail', () => {
    const mesh = entries.find(entry => entry.kind === 'mesh.leftOut');
    assert.deepEqual([mesh.where, mesh.reason], ['Group/Broken1, Group/Broken2, Group/Broken3, Group/Broken4, Group/Broken5 and 1 more',
        'Assets/Meshes/Broken.asset: Unsupported Unity Mesh version']);
    for (const { detail, where, reason } of entries) assert.equal(detail, `${where}: ${reason}`);
    const settings = convertPackage('foliage-and-fades', 'FoliageAndFades.unity').entries.filter(entry => entry.kind === 'material');
    assert.ok(settings.length > 0);
    for (const entry of settings) assert.equal('where' in entry || 'reason' in entry, false, entry.detail);
});

test('objects that share a name, a path and a reason count as the number of them', () => {
    const { entries: twins } = convertPackage('left-out-parts', 'SameNames.unity'), stored = 'a00000000000000000000000000000f1';
    assert.deepEqual(twins.map(({ title, count, detail }) => [title, count, detail]), [
        ['Prefabs', 2, 'Assets/Scenes/SameNames.unity: prefab a0000000000000000000000000000006 x 2: the package does not have the prefab a0000000000000000000000000000006'],
        ['Meshes', 8, 'Wall x 2, Door, Gate, Roof, Stair and 2 more: the package does not have the mesh asset a0000000000000000000000000000007'],
        ['Meshes and materials stored in a scene or a prefab', 2, `Chest x 2: embedded Mesh ${stored}/4300001 v11, embedded Material ${stored}/2100001 slot 0; renderer omitted`],
        ['Meshes and materials stored in a scene or a prefab', 1, `Lamp: embedded Material ${stored}/2100001 slot 0; renderer omitted`],
    ]);
});

test('each kind of content that the converter skips is named, for the objects of the scene where it is on', () => {
    const skipped = convertPackage('left-out-parts', 'SkippedKinds.unity');
    assert.deepEqual(skipped.report, [
        'mesh.skinned: Hero, GuardWhole: a skinned mesh is not converted, so a character, a cloth or another moving model is missing',
        'light.leftOut: Lamp: a spot light or an area light is not converted',
        'particles.leftOut: Smoke: a particle system is not converted',
        'renderer.leftOut: Rope: a line is not converted',
        'renderer.leftOut: Sign: a sprite is not converted',
        'renderer.leftOut: Sparks: a trail is not converted',
        'camera.leftOut: MainCamera, GuardWhole: a camera is not converted',
        'component.leftOut: Crate, GuardWhole, GuardWithLess: a BoxCollider is not converted',
        'script.leftOut: Crate: the script Door.cs is not converted',
    ]);
    assert.match(skipped.entities.get('Crate'), /meshPrimitive = Cube/);
});

test('both ports skip the same components with the same words', () => {
    const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const components = [...read('src/convert.js').matchAll(/^    (\d+): \['([^']+)', '([^']+)'\],$/gm)].map(m => m.slice(1));
    assert.ok(components.length > 0);
    assert.deepEqual([...read('dotnet/UnityConverter/SkippedComponents.cs').matchAll(/^        \["(\d+)"\] = \("([^"]+)", "([^"]+)"\),$/gm)].map(m => m.slice(1)), components);
});

test('both ports have the same kinds, and each kind that they report is one of them', () => {
    const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const kinds = [...read('src/convert.js').matchAll(/^    '([^']+)': \['(missing|changed|note)', '([^']+)'\],$/gm)].map(m => m.slice(1));
    assert.deepEqual([...read('dotnet/UnityConverter/ReportKinds.cs').matchAll(/^        \("([^"]+)", "([^"]+)", "([^"]+)"\),$/gm)].map(m => m.slice(1)), kinds);
    const folder = 'dotnet/UnityConverter/', csharp = fs.readdirSync(new URL(`../${folder}`, import.meta.url))
        .filter(file => file.endsWith('.cs') && file !== 'ShaderGraphCli.cs').map(file => read(folder + file));
    const used = [read('src/convert.js'), ...csharp].flatMap(text => [
        ...text.matchAll(/(?:note(?:Dropped|LeftOut)|NoteDropped|LeftOutParts\.Note|Problems\.Add\(|[ .][lL]eaveOut)\(["']([^"']+)["']/g),
        ...text.matchAll(/onvertOrLeaveOut\(ctx,[^;]*?["']([\w.]+)["']/g),
        ...text.matchAll(/kind: '([^']+)', reason/g),
        ...text.matchAll(/^ +\d+: \['([^']+)', '/gm)].map(m => m[1]));
    assert.deepEqual([...new Set(used)].sort(), kinds.map(k => k[0]).sort());
});

test('a material without its texture is converted, and Unity\'s own material and that of the model are not named', () => {
    assert.match(entities.get('LostTexture'), /MeshRenderer\.material = \[path="Materials_Unity\/Paint__/);
    for (const name of ['DefaultMaterial', 'Box', 'LostMaterial']) assert.doesNotMatch(entities.get(name), /MeshRenderer\.material/, name);
});

test('a volume profile that is damaged is named, and the scene is converted', () => {
    const damaged = convertPackage('left-out-parts', 'DamagedProfile.unity');
    assert.match(damaged.entities.get('First'), /meshPrimitive = Cube/);
    assert.deepEqual(damaged.report, [kLostTexture, 'volume.leftOut: Assets/Volumes/Rubbish.asset: the file holds no volume profile']);
});

test('a material that lost its texture is named in each scene of a run', () => {
    const { status, stderr, report } = convertPackage('left-out-parts', ['LeftOutParts.unity', 'DamagedProfile.unity']);
    assert.equal(status, 0, stderr);
    assert.equal(report.includes(kLostTexture), true, report.join('\n'));
});

test('a fault of the machine stops the run: here the project cannot take the copy of a model', () => {
    const blocked = convertPackage('left-out-parts', 'LeftOutParts.unity', project => {
        fs.mkdirSync(path.join(project, 'assets'));
        fs.writeFileSync(path.join(project, 'assets', 'Models_Unity'), 'a file, not a folder');
    });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /Models_Unity/);
});

test('a full disk stops the run, and the error names the file', context => {
    const require = createRequire(import.meta.url), { writeFile } = require('../src/write-file.js');
    context.mock.method(require('fs'), 'writeFileSync', () => {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' });
    });
    assert.throws(() => writeFile('project/assets/Town.scene', ''), { syscall: 'write', message: /no space left on device.*project\/assets\/Town\.scene/ });
});

test('an object or a mesh that an instance removes is not in the scene', () => {
    assert.match(entities.get('PropWithRemovals'), /meshPrimitive = Cube/);
    assert.equal([...entities.values()].filter(block => /meshPrimitive = Capsule/.test(block)).length, 1);
});
