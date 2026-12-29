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

test('a group that an instance switches off shows all its levels', () => {
    assert.deepEqual(['Trunk of all', 'Far trunk of all', 'Far leaves of all'].map(meshOf), ['SM_Oak', 'SM_Oak', 'SM_Oak_Leaves']);
});

test('a level that no group has keeps its name only when the model has no level 0', () => {
    assert.deepEqual([meshOf('Alone'), meshOf('Stump')], ['SM_Oak_Leaves', 'SM_Stump_LOD1']);
});

test('the hash is the 64-bit xxHash', () => {
    assert.equal(xxHash64(''), BigInt.asIntN(64, 0xEF46DB3751D8E999n).toString());
    assert.equal(xxHash64('a'), BigInt.asIntN(64, 0xD24EC4F1A98C6E5Bn).toString());
    assert.equal(xxHash64('Nobody inspects the spammish repetition'), BigInt.asIntN(64, 0xFBCEA83C8A378BF1n).toString());
});
