// A builtin plane of the source is 10 x 10 units, and the plane of the engine is 1 x 1. The package is made up; the C#
// suite reads the same files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertPackage } from './fixtures/convert-package.mjs';

const { status, stderr, entities } = convertPackage('builtin-plane', 'BuiltinPlane.unity');

test('a plane has the size of the source', () => {
    assert.equal(status, 0, stderr);
    assert.match(entities.get('Floor'), /scale = \(20, 3, 5\)[^]*meshPrimitive = Plane/);
    assert.match(entities.get('Shelf'), /scale = \(10, 1, 10\)[^]*meshPrimitive = Plane/); // the object below it is off
});

test('an object below a plane keeps its place and its size', () => {
    assert.match(entities.get('Table'), /scale = \(1, 1, 1\)/);
    assert.doesNotMatch(entities.get('Table'), /MeshRenderer/);
    const table = /id="(.*?)"/.exec(entities.get('Table'))[1];
    assert.match(entities.get('Table [plane]'), new RegExp(`parent="${table}"[^]*scale = \\(10, 1, 10\\)[^]*meshPrimitive = Plane[^]*shadowCasting = On`));
    assert.match(entities.get('Cup'), new RegExp(`parent="${table}"[^]*position = \\(2, 0, 3\\)[^]*scale = \\(1, 1, 1\\)`));
});
