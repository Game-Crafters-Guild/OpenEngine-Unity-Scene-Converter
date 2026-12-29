// One part of a scene that cannot be converted never stops the scene: it is left out, everything else is converted, and
// the report names the part by its path with the reason. The package is made up; the C# suite reads the same files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertPackage } from './fixtures/convert-package.mjs';

const { status, stderr, report, entities } = convertPackage('left-out-parts', 'LeftOutParts.unity');

test('the scene converts to its end, with every part that is fine', () => {
    assert.equal(status, 0, stderr);
    for (const [name, mesh] of [['First', 'Cube'], ['BadMaterial', 'Cube'], ['Loop', 'Cube'], ['Lid', 'Sphere'], ['Handle', 'Capsule'], ['Last', 'Cube']])
        assert.match(entities.get(name) ?? '', new RegExp(`meshPrimitive = ${mesh}`), name);
    for (const name of ['Broken1', 'Broken6', 'NoMesh', 'PropWithBadOverrides'])
        assert.doesNotMatch(entities.get(name), /MeshRenderer/, `${name} draws no wrong mesh`);
});

test('the report names each part that is left out, with its path and the reason', () => {
    assert.deepEqual(report.filter(line => !line.startsWith('lodGroup.runtimeSelection')), [
        'prefab.reference: Assets/Scenes/LeftOutParts.unity: Duplicate Unity document identity 1000',
        'prefab.reference: Assets/Scenes/LeftOutParts.unity: Duplicate Unity document identity 1001',
        'prefab.leftOut: Assets/Prefabs/Loop.prefab: Inner: the prefab contains itself',
        'prefab.leftOut: Assets/Scenes/LeftOutParts.unity: Canvas: no object in Assets/Prefabs/Canvas.prefab can be converted',
        'prefab.leftOut: Assets/Scenes/LeftOutParts.unity: Lost: the package does not have the prefab a0000000000000000000000000000006',
        'lodGroup.leftOut: Group: Unresolved LODGroup renderer a0000000000000000000000000000001/9999',
        'mesh.leftOut: Group/Broken1, Group/Broken2, Group/Broken3, Group/Broken4, Group/Broken5 and 1 more: Assets/Meshes/Broken.asset: Unsupported Unity Mesh version',
        'mesh.leftOut: Group/Pillar: Unsupported builtin MeshFilter reference: Cylinder',
        'mesh.leftOut: NoMesh: the package does not have the mesh asset a0000000000000000000000000000007',
        'mesh.leftOut: PropWithBadOverrides: Unsupported builtin MeshFilter reference: Quad',
        'material.leftOut: BadMaterial: slot 0: Invalid source reference not-a-guid/2100000',
        'prefab.override: PropWithBadOverrides: Invalid material array size 99999 (Assets/Prefabs/Prop.prefab)',
        'prefab.override: PropWithBadOverrides: Unresolved LODGroup override 777 (Assets/Prefabs/Prop.prefab)',
        'prefab.override: PropWithBadOverrides: Unresolved MeshFilter override 777, so the mesh of the prefab stays (Assets/Prefabs/Prop.prefab)',
        'prefab.override: PropWithRemovals: Unresolved removed object 888, so it is still there (Assets/Prefabs/Prop.prefab)',
    ]);
});

test('an object or a mesh that an instance removes is not in the scene', () => {
    assert.match(entities.get('PropWithRemovals'), /meshPrimitive = Cube/);
    assert.equal([...entities.values()].filter(block => /meshPrimitive = (Sphere|Capsule)/.test(block)).length, 2);
});
