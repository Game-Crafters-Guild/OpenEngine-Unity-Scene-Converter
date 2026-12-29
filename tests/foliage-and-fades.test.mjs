// A foliage shader keeps leaf and wood apart, and a see-through surface with a long fade must not become a wall. The
// package is made up; the C# suite reads the same files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertPackage } from './fixtures/convert-package.mjs';

const { status, stderr, report, entities, materials } = convertPackage('foliage-and-fades', 'FoliageAndFades.unity');
const { Birch, Flowers, Shrub } = Object.fromEntries(materials);
const isOff = name => /MeshRenderer\.enabled = false/.test(entities.get(name));

test('leaf and wood each have their texture, tiling, normal map and color', () => {
    assert.equal(status, 0, stderr);
    assert.equal(Birch.surfaceShader, 'foliage.glsl');
    assert.deepEqual(Object.entries(Birch.textures).map(([slot, { path, tiling, offset }]) => [slot, path, tiling, offset]), [
        ['albedoMap', 'Textures_Unity/Birch_Leaves.png', undefined, undefined],
        ['trunkMap', 'Textures_Unity/Birch_Bark.png', [2, 2], [0.25, -1.5]],
        ['normalMap', 'Textures_Unity/Birch_Leaves_Normal.png', undefined, undefined]]);
    const { baseColor, leafVariation, leafWideVariation, trunkColor, trunkVariation, leafNormalStrength, trunkNormalStrength, roughness, trunkRoughness } = Birch.properties;
    assert.deepEqual({ baseColor, leafVariation, leafWideVariation, trunkColor, trunkVariation }, {
        baseColor: [1, 0.2140411, 0, 1], leafVariation: [0, 1, 0], leafWideVariation: [0, 0, 1],
        trunkColor: [0.2140411, 0.2140411, 0.2140411], trunkVariation: [1, 1, 1] });
    assert.deepEqual([leafNormalStrength, trunkNormalStrength, roughness, trunkRoughness], [0.75, 0, 0.9, 0.7]);
    assert.deepEqual([Birch.properties.fineCellsPerMeter, Birch.properties.wideCellsPerMeter], [0.5, 0.25]);
});

test('the cards are cut out by the value of the shader, and they have the sides of the source', () => {
    assert.deepEqual([Birch, Flowers, Shrub].map(m => [m.alphaMode, m.properties.alphaCutoff, m.doubleSided, m.ignoreVertexColor]),
        [['Mask', 0.25, true, undefined], ['Mask', 0.5, true, undefined], ['Mask', 0.5, undefined, undefined]]);
});

test('without the noise the texture gives the color, and a flat color goes without the texture', () => {
    assert.deepEqual([Flowers.properties.baseColor, Flowers.properties.leafVariation, Flowers.properties.leafTextured], [[1, 1, 1, 1], [1, 1, 1], true]);
    assert.deepEqual(Object.keys(Flowers.textures), ['albedoMap']);
    const { baseColor, leafTextured, trunkColor, trunkVariation, trunkTextured, topAmount, topExponent } = Shrub.properties;
    assert.deepEqual({ baseColor, leafTextured, trunkColor, trunkVariation, trunkTextured, topAmount, topExponent },
        { baseColor: [0, 1, 0, 1], leafTextured: false, trunkColor: [1, 0, 0], trunkVariation: [0, 0, 1], trunkTextured: false, topAmount: 3, topExponent: 2 });
    assert.ok(report.includes('material: Foliage Shrub: the emission is not converted'));
});

test('water has the color of deep water, and its opacity; a clear solid with the same colors is not water', () => {
    const { alphaMode, properties: { baseColor, opacity, roughness } } = materials.get('Pond');
    assert.deepEqual({ alphaMode, baseColor, opacity, roughness }, { alphaMode: 'Blend', baseColor: [0, 0.2140411, 1, 0.9], opacity: 0.9, roughness: 0.25 });
    assert.deepEqual(materials.get('Crystal').properties.baseColor, [1, 0, 0, 1]);
    assert.ok(!report.some(line => line.includes('Crystal')));
    assert.ok(report.includes('material: Water Pond: the color of deep water is converted; the color of shallow water, the foam and the waves are not'));
});

// The material of the pane had a particle shader before, and that of the smoke has soft particles switched off.
test('a dense surface with a long fade is hidden and named, any other is shown', () => {
    assert.deepEqual([...entities.keys()].filter(isOff), ['Fog', 'StockFog']);
    for (const name of ['Glow', 'Haze', 'Pane', 'Smoke']) assert.match(entities.get(name), /meshPrimitive = Cube/, name);
    const reason = 'in front of other objects. The converter cannot write this fade, and without it the surface is a wall, so its renderer is off';
    assert.deepEqual(report.filter(line => line.startsWith('mesh.')), [
        `mesh.hidden: Fog: Assets/Materials/Fog.mat: the surface fades over 25 m ${reason}`,
        `mesh.hidden: StockFog: Assets/Materials/StockFog.mat: the surface fades over 30 m ${reason}`]);
});
