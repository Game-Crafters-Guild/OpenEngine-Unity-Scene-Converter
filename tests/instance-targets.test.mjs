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

test('a change that names no object is left out and named, and one that the converter does not use is not named', () => {
    assert.match(entities.get('Unchanged'), /position = \(0, 0, 0\)/);
    assert.deepEqual(report, [
        'prefab.override: Unchanged: No file lists the object with the changed m_IsActive (Assets/Prefabs/Lantern.prefab)',
        'prefab.override: Unchanged: No file lists the object with the changed m_LocalPosition.y (Assets/Prefabs/Lantern.prefab)',
        'prefab.override: Unchanged: No file lists the object with the changed m_Materials (Assets/Prefabs/Lantern.prefab)',
    ]);
});
