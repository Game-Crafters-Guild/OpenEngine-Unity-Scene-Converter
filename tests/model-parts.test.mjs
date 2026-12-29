// A change of a prefab instance finds its object inside a model of the newer kind, whose ids are hashes of the paths of
// its objects. The package is made up; the C# suite reads the same files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertPackage } from './fixtures/convert-package.mjs';

const { status, stderr, report, entities } = convertPackage('model-parts', 'ModelParts.unity');
const kPainted = /material = \[path="Materials_Unity\/Paint__/;

test('a part of a model takes the changes of its renderer, its name and whether it is on', () => {
    assert.equal(status, 0, stderr);
    assert.match(entities.get('Painted wheel'), kPainted);
    assert.match(entities.get('Painted wheel'), /position = \(-1, 0, 0\)[^]*meshName = "SM_Cart_Wheel"[^]*shadowCasting = Off/);
    assert.doesNotMatch(entities.get('Cart'), /material|shadowCasting = Off/);
    assert.equal(entities.has('Door that is off'), false);
    assert.match(entities.get('Wagon wheel'), kPainted); // in a nested prefab
    assert.match(entities.get('Kept'), kPainted); // below a root of its own
});

test('a model with levels takes the material of level 0, also when the file lists a later level first', () => {
    assert.match(entities.get('Grass'), kPainted);
    assert.match(entities.get('Grass and moss'), kPainted);
    assert.doesNotMatch(entities.get('Far moss'), /material/);
    assert.match(entities.get('Near'), /^LODGroup\.bias = 0\.82$/m); // log2(0.5 / 0.2) - 0.5
});

test('a change without an object is named, and no other object takes it', () => {
    for (const name of ['Outdated', 'Outdated wheel', 'Twins']) assert.doesNotMatch(entities.get(name), /material|shadowCasting = Off/, name);
    // The twins have one path, so the ids of the two are not known.
    assert.deepEqual(report.filter(line => /^(prefab\.|lodGroup\.levelMaterial)/.test(line)), [
        'prefab.override: Moved: The converter has no object for the changed m_IsActive of Wheels (Assets/Models/SM_Cart.fbx)',
        'prefab.override: Moved: The converter has no object for the changed m_LocalPosition.x of SM_Cart_Tür (Assets/Models/SM_Cart.fbx)',
        'prefab.override: Moved: Unresolved MeshFilter override -5744305917784895833, so the mesh of the prefab stays (Assets/Models/SM_Cart.fbx)',
        'prefab.override: Outdated: No object has the id -3037436221236286565 or -2018819448776146602 or 6013834695561384078 or -8755093868958725265, so the change is left out; most likely an earlier version of the file had the object (Assets/Models/SM_Cart.fbx)',
        'prefab.override: Twins: The converter has no object for the changed m_Materials (Assets/Models/SM_Twins.fbx)',
        'lodGroup.levelMaterial: Grass and moss, Far moss, Bush/Near: A later level has a material of its own, and the engine draws it with the material of the first level',
    ]);
});
