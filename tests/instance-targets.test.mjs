// A change of a prefab instance finds its object: in a nested prefab that no file lists, and at the root of a model. A
// change that names no object is left out and named. The package is made up; the C# suite reads the same files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertPackage } from './fixtures/convert-package.mjs';

const { status, stderr, report, entities } = convertPackage('instance-targets', 'InstanceTargets.unity');

test('a change of an object in a nested prefab goes to that object, not to the root', () => {
    assert.equal(status, 0, stderr);
    for (const name of ['InnerOff', 'InnerRenamed', 'InnerHidden', 'InnerMoved']) {
        assert.match(entities.get(name) ?? '', /position = \(0, 0, 0\)[^]*meshPrimitive = Cube/, name);
        assert.doesNotMatch(entities.get(name), /enabled = false/, name);
    }
    assert.match(entities.get('NewName'), /meshPrimitive = Sphere/);
    assert.match(entities.get('Hidden'), /meshPrimitive = Sphere[^]*enabled = false/);
    assert.match(entities.get('Moved'), /position = \(7, 0, 0\)/);
    assert.equal(entities.has('Inner'), false); // the one that is off
});

test('a change of an object or a mesh that a prefab in between removed does not bring it back', () => {
    assert.equal(entities.has('StillRemoved'), false); // nothing of it is left to draw
    assert.equal([...entities.values()].some(block => /meshPrimitive = Capsule/.test(block)), false);
});

test('a change of the root of a model applies when a prefab wraps the model', () => {
    assert.match(entities.get('Painted'), /position = \(0, 3, 0\)[^]*material = \[path="Materials_Unity\/Paint__[^]*shadowCasting = Off/);
    assert.doesNotMatch(entities.get('Unchanged'), /material|shadowCasting = Off/);
});

test('a change of a model with ids of the older kind goes to the object that the import settings list', () => {
    assert.equal([...entities.keys()].some(name => name.startsWith('ChestOff') || name === 'SM_Chest_Lock'), false); // off
    assert.match(entities.get('Chest'), /position = \(2, 0, 0\)[^]*rotation = \(0, 0, 0, 1\)[^]*shadowCasting = Off/);
    assert.doesNotMatch(entities.get('Chest'), /material/);
    // The lid of this chest is off, and so is the handle on it. The strongbox has both.
    const idOf = name => /^id="([^"]+)"/.exec(entities.get(name))[1];
    assert.match(entities.get('SM_Chest_Lid'), new RegExp(`parent="${idOf('Strongbox')}"[^]*position = \\(0, 1, 0\\)`));
    assert.match(entities.get('SM_Chest_Handle'), new RegExp(`parent="${idOf('SM_Chest_Lid')}"[^]*position = \\(0, 0.1, 0\\)`));
    assert.match(entities.get('Stool'), /position = \(4, 0, 0\)[^]*enabled = false/);
});

test('an object with another name keeps its mesh', () => {
    assert.match(entities.get('Strongbox'), /meshName = "SM_Chest"/);
    assert.match(entities.get('Padlock'), /meshName = "SM_Chest_Lock"/);
    assert.match(entities.get('Bolt'), /meshName = "SM_Chest_Lock"/); // in a nested prefab
});

test('a model whose objects are above each other converts', () => {
    assert.match(entities.get('Knot'), /meshName = "SM_Knot_End"/);
    assert.match(entities.get('SM_Knot'), /meshName = "SM_Knot"/);
});

test('a change that names no object is left out and named, and one that the converter does not use is not named', () => {
    assert.match(entities.get('Unchanged'), /position = \(0, 0, 0\)/);
    assert.deepEqual(report, [
        'prefab.override: Unchanged: The converter has no object for the changed m_IsActive (Assets/Prefabs/Lantern.prefab)',
        'prefab.override: Unchanged: The converter has no object for the changed m_LocalPosition.y (Assets/Prefabs/Lantern.prefab)',
        'prefab.override: Unchanged: The converter has no object for the changed m_Materials (Assets/Prefabs/Lantern.prefab)',
    ]);
});
