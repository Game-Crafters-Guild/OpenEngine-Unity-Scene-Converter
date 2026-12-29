// An object shows the mesh that its reference names, not the one that has the name of the object. The package is made
// up; the C# suite reads the same files.
import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertPackage } from './fixtures/convert-package.mjs';

const { xxHash64 } = createRequire(import.meta.url)('../src/xxhash64.js');
const { status, stderr, report, entities } = convertPackage('model-meshes', 'ModelMeshes.unity');
const meshOf = name => /meshName = "(.*)"/.exec(entities.get(name) ?? '')?.[1];

test('the id of a reference gives the mesh, also when the object has the name of another one', () => {
    assert.equal(status, 0, stderr);
    assert.equal(meshOf('Tray'), 'SM_Cabinet_Drawer_01');
    assert.equal(meshOf('SM_Cabinet_Drawer_01 (1)'), 'SM_Cabinet_Drawer_02');
});

test('a mesh with a name of its own is asked for by that name', () => {
    assert.deepEqual([meshOf('Cover'), meshOf('Pot')], ['Mesh.002', 'Mesh.001']);
});

test('an id that the model does not have: the name of the object decides, or the mesh is left out and named', () => {
    assert.equal(meshOf('SM_Cabinet_Drawer_02 (1)'), 'SM_Cabinet_Drawer_02');
    assert.doesNotMatch(entities.get('Lost'), /MeshRenderer/);
    assert.deepEqual(report.filter(line => line.startsWith('mesh.')), ['mesh.leftOut: Furniture/Lost: Assets/Models/SM_Cabinet.fbx: the model has no mesh with the id 4242']);
});

test('one level of a group is converted, by the name that the engine gives to a mesh with its levels', () => {
    assert.deepEqual([meshOf('Trunk near'), meshOf('Leaves near')], ['SM_Oak', 'SM_Oak_Leaves']);
    assert.ok(!entities.has('Trunk far') && !entities.has('Leaves far'));
});

test('the levels of an object change at about the heights of the source, also when an instance changes a height', () => {
    // The engine changes them at 0.5 and 0.2 of the picture, the source at 0.125 and 0.05: two steps of log2 later, less 0.5 for the sphere.
    assert.match(entities.get('Trunk near'), /^LODGroup\.bias = 1\.5$/m);
    for (const name of ['Trunk of all', 'Leaves near', 'Alone']) assert.doesNotMatch(entities.get(name), /LODGroup/);
});

test('a group that an instance switches off shows all its levels', () => {
    assert.deepEqual(['Trunk of all', 'Far trunk of all', 'Far leaves of all'].map(meshOf), ['SM_Oak', 'SM_Oak', 'SM_Oak_Leaves']);
});

test('a group whose first level is not shown gives the first level that is', () => {
    const { status, stderr, report, entities } = convertPackage('model-meshes', 'ShownLevels.unity');
    assert.equal(status, 0, stderr);
    const shown = name => /MeshRenderer/.test(entities.get(name) ?? '') && !/enabled = false/.test(entities.get(name));
    const shownOf = name => [`Near ${name}`, `Far ${name}`].filter(shown);
    assert.deepEqual(shownOf('as it is'), ['Near as it is']);
    for (const name of ['switched off', 'disabled', 'removed', 'lost']) assert.deepEqual(shownOf(name), [`Far ${name}`]);
    assert.deepEqual(shownOf('with gaps'), ['Near with gaps']);
    assert.match(entities.get('Near with gaps'), /^LODGroup\.bias = 0\.5$/m);
    for (const name of ['In both levels', 'With it']) assert.ok(shown(name) && !/LODGroup/.test(entities.get(name)), name);
    assert.deepEqual(shownOf('without group'), ['Near without group', 'Far without group']);
    assert.ok(entities.has('Near with nothing on') && entities.has('Far with nothing on'));
    assert.deepEqual(['Shared', 'Other'].filter(shown), ['Shared', 'Other']);
    // The far shape stays only as the parent of the object below it.
    assert.deepEqual(['Near shape', 'Far shape', 'Far shape [plane]', 'Nest'].filter(shown), ['Near shape', 'Nest']);
    assert.match(entities.get('Far shape'), /scale = \(1, 1, 1\)/);
    assert.deepEqual(report.filter(line => /^(mesh|lodGroup\.l)/.test(line)), [
        'lodGroup.laterLevels: 3 mesh object(s) of later levels left out: a mesh of the engine has its own levels',
        'mesh.leftOut: Lost model/Near lost: the package does not have the mesh asset e00000000000000000000000000000ff']);
});

test('a level that no group has keeps its name only when the model has no level 0', () => {
    assert.deepEqual([meshOf('Alone'), meshOf('Stump')], ['SM_Oak_Leaves', 'SM_Stump_LOD1']);
});

test('the hash is the 64-bit xxHash', () => {
    assert.equal(xxHash64(''), BigInt.asIntN(64, 0xEF46DB3751D8E999n).toString());
    assert.equal(xxHash64('a'), BigInt.asIntN(64, 0xD24EC4F1A98C6E5Bn).toString());
    assert.equal(xxHash64('Nobody inspects the spammish repetition'), BigInt.asIntN(64, 0xFBCEA83C8A378BF1n).toString());
});
