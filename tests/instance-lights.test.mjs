// A light that a prefab instance switches off, changes or removes stays so in the scene, and the other instances of the
// prefab keep theirs. The package is made up; the C# suite reads the same files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertPackage } from './fixtures/convert-package.mjs';

const { status, stderr, report, entities } = convertPackage('instance-lights', 'InstanceLights.unity');
const light = name => Object.fromEntries([...(entities.get(name) ?? '').matchAll(/^Light\.(\w+) = (.*)$/gm)].map(m => [m[1], m[2]]));
const kLamp = { type: '1', color: '(1, 0.5, 0.25)', intensity: '200000', intensityUnit: 'Candela', range: '5', castsShadows: 'true', shadowResolutionTier: '3' };

test('the instance decides whether its light is on', () => {
    assert.equal(status, 0, stderr);
    assert.deepEqual(light('Off'), { ...kLamp, enabled: 'false' });
    assert.deepEqual(light('Unchanged'), kLamp);
});

test('the instance changes the values of its own light only', () => {
    assert.deepEqual(light('Changed'), { ...kLamp, color: '(0.1, 0.2, 0.3)', intensity: '50000', range: '3', shadowResolutionTier: '1' });
    const { shadowResolutionTier, ...unshadowed } = kLamp;
    assert.deepEqual(light('NoShadows'), { ...unshadowed, castsShadows: 'false' });
});

test('the instance changes the type of a light, also from a type without a counterpart', () => {
    assert.deepEqual(light('SpotToPoint'), {});
    assert.deepEqual(light('Spot'), { type: '1', color: '(1, 0.5, 0.25)', intensity: '300000', intensityUnit: 'Candela', range: '7', castsShadows: 'false' });
});

test('a light that the instance removes is not in the scene, and a change of it does not reach the light in its place', () => {
    assert.equal(entities.has('Removed'), false);
    assert.deepEqual(light('Swapped'), { type: '1', color: '(1, 0.5, 0.25)', intensity: '500000', intensityUnit: 'Candela', range: '6', castsShadows: 'false' });
});

test('a light in a nested prefab is reached by its listed id, and by an id that the file does not list', () => {
    assert.deepEqual(light('Lamp'), { ...kLamp, enabled: 'false' });
    assert.deepEqual(light('ListedOff'), { ...kLamp, enabled: 'false' });
    assert.deepEqual(light('BareLamp'), { ...kLamp, enabled: 'false' }); // the light of BareRemoved is gone
    assert.deepEqual(report, ['light.leftOut: Off/Spot, Changed/Spot, NoShadows/Spot, Removed/Spot, SpotToPoint and 6 more: a spot light or an area light is not converted']);
});
