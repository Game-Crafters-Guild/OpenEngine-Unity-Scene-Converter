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
        'lodGroup.levelMaterial: Grass and moss, Far moss, Bush/Near: A later level has a material of its own, and the engine draws it with the material of the first level',
        'prefab.override: Moved: The converter has no object for the changed m_IsActive of Wheels (Assets/Models/SM_Cart.fbx)',
        'prefab.override: Moved: The converter has no object for the changed m_LocalPosition.x of SM_Cart_Tür (Assets/Models/SM_Cart.fbx)',
        'prefab.override: Moved: Unresolved MeshFilter override -5744305917784895833, so the mesh of the prefab stays (Assets/Models/SM_Cart.fbx)',
        'prefab.override: Outdated: No object has the id -3037436221236286565 or -2018819448776146602 or 6013834695561384078 or -8755093868958725265, so the change is left out; most likely an earlier version of the file had the object (Assets/Models/SM_Cart.fbx)',
        'prefab.override: Twins: The converter has no object for the changed m_Materials (Assets/Models/SM_Twins.fbx)',
    ]);
});

test('what a model has in its file decides whether it is converted, not the name of the file', () => {
    const placed = convertPackage('model-parts', 'PlacedModels.unity');
    assert.equal(placed.status, 0, placed.stderr);
    assert.match(placed.entities.get('Boulder'), kPainted); // Rock.fbx, a model without a skin
    assert.match(placed.entities.get('Boulder'), /meshName = "Rock"/);
    assert.match(placed.entities.get('Buckle'), /position = \(0, 1, 0\)[^]*meshName = "Buckle"/); // the only mesh of SM_Hero.fbx without a skin
    assert.doesNotMatch(placed.entities.get('Hero'), /MeshRenderer/);
    // The root of a model has a known place, and a bone has none.
    const [, heroId] = /^id="([^"]+)"/.exec(placed.entities.get('Hero'));
    assert.match(placed.entities.get('Stone at the feet'), new RegExp(`parent="${heroId}"[^]*meshName = "Rock"`));
    for (const name of ['Hat', 'Lantern', 'Helmet', 'Head']) assert.equal(placed.entities.has(name), false, name);
    // Of the two skinned meshes, the cloak of the hero is off, and so is the body of the squire.
    assert.deepEqual(placed.report, [
        'mesh.leftOut: Hero/Head/Lantern, Hero/Head/Hat, Guard/Head/Helmet: it is on a bone or a turned part of a skinned model, and the place of such a part is not known',
        'mesh.skinned: Hero/SM_Hero, Squire/Cloak, Guard/SM_Hero, Guard/Cloak: a skinned mesh is not converted, so a character, a cloth or another moving model is missing',
        'light.leftOut: Hero/Head/Lantern: it is on a bone or a turned part of a skinned model, and the place of such a part is not known',
    ]);
});

test('a mesh of a skinned model is converted only when its place and its geometry are known', () => {
    const scene = convertPackage('model-parts', 'SkinnedModels.unity');
    assert.equal(scene.status, 0, scene.stderr);
    // The first mesh of Knight.fbx has no skin, and it is not the mesh of the object at the root.
    assert.match(scene.entities.get('Clasp'), /position = \(0, 1, 0\)[^]*meshName = "Clasp"/);
    assert.match(scene.entities.get('Belt'), /position = \(0, 0.8, 0\)[^]*meshName = "Belt"/);
    assert.match(scene.entities.get('Hammer'), /position = \(-1, 0, 0\)[^]*meshName = "Cube"/); // Smith.fbx has a name for each geometry
    assert.doesNotMatch(scene.entities.get('Knight') + scene.entities.get('Smith'), /MeshRenderer/);
    // Monk.fbx does not say which object the stool is attached to, so it is at the root.
    const [, monkId] = /^id="([^"]+)"/.exec(scene.entities.get('Monk'));
    assert.match(scene.entities.get('Stool'), new RegExp(`parent="${monkId}"[^]*meshName = "Rock"`));
    // The sword and the pouch are below a bone and below a turned mesh. Scribe.fbx is a text file, and Locator.fbx has no mesh.
    assert.deepEqual([...scene.entities.keys()], ['Knight', 'Clasp', 'Belt', 'Smith', 'Hammer', 'Monk', 'Stool']);
    assert.deepEqual(scene.report, [
        'mesh.leftOut: Knight/Sword, Knight/Pouch, Knight/Hips, Knight/Sword/Gem, Scribe/Bone/Cap: it is on a bone or a turned part of a skinned model, and the place of such a part is not known',
        'mesh.leftOut: Marker: the model file has no mesh',
        'mesh.leftOut: Smith/Nail: another mesh of the model has the same name, and only the first one is converted',
        'mesh.skinned: Knight/Knight_Body, Smith/Smith_Body, Scribe, Monk/Monk_Body: a skinned mesh is not converted, so a character, a cloth or another moving model is missing',
        'light.leftOut: Knight/Hips: it is on a bone or a turned part of a skinned model, and the place of such a part is not known',
    ]);
});
