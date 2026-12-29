import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CONVERT = fileURLToPath(new URL('../src/convert.js', import.meta.url));
const CUBE = '{fileID: 10202, guid: 0000000000000000e000000000000000, type: 0}';
const SCENE = '00000000000000000000000000abcdef', PREFAB = '00000000000000000000000000fedcba';

function cube(base, name, castMode) {
    return `--- !u!1 &${base}
GameObject:
  m_Name: ${name}
  m_IsActive: 1
--- !u!4 &${base + 1}
Transform:
  m_GameObject: {fileID: ${base}}
  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}
  m_LocalPosition: {x: 0, y: 0, z: 0}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_Father: {fileID: 0}
--- !u!33 &${base + 2}
MeshFilter:
  m_GameObject: {fileID: ${base}}
  m_Mesh: ${CUBE}
--- !u!23 &${base + 3}
MeshRenderer:
  m_GameObject: {fileID: ${base}}
  m_Enabled: 1
  m_CastShadows: ${castMode}
  m_ReceiveShadows: 1
  m_RenderingLayerMask: 5
`;
}

// A prefab that casts, placed with its cast mode overridden to 0.
const instance = `--- !u!1001 &900
PrefabInstance:
  m_Modification:
    m_TransformParent: {fileID: 0}
    m_Modifications:
    - target: {fileID: 103, guid: ${PREFAB}, type: 3}
      propertyPath: m_CastShadows
      value: 0
      objectReference: {fileID: 0}
  m_SourcePrefab: {fileID: 100100000, guid: ${PREFAB}, type: 3}
`;

test('each cast mode becomes the shadow casting of the engine, and no removed field is written', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-shadow-casting-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const put = (guid, name, text) => {
        fs.mkdirSync(path.join(dir, 'pkg', guid), { recursive: true });
        fs.writeFileSync(path.join(dir, 'pkg', guid, 'pathname'), `Assets/${name}\n`);
        fs.writeFileSync(path.join(dir, 'pkg', guid, 'asset'), text);
    };
    put(PREFAB, 'Overridden.prefab', cube(100, 'Overridden', 1));
    put(SCENE, 'Shadows.unity', cube(200, 'NoShadow', 0) + cube(300, 'Shadow', 1) + cube(400, 'TwoSided', 2)
        + cube(500, 'ShadowProxy', 3) + instance);
    const out = path.join(dir, 'Shadows_unity.scene');
    const run = spawnSync(process.execPath,
        [CONVERT, '--pkg', path.join(dir, 'pkg'), '--scene', 'Shadows.unity', '--out', out, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);

    const text = fs.readFileSync(out, 'utf8');
    const casting = Object.fromEntries(text.split('[entity ').slice(1).map(entity => [
        /Name\.value = "([^"]+)"/.exec(entity)?.[1], /MeshRenderer\.shadowCasting = (\w+)/.exec(entity)?.[1]]));
    assert.equal(casting.NoShadow, 'Off');
    assert.equal(casting.Shadow, 'On');
    assert.equal(casting.TwoSided, 'On');
    assert.equal(casting.ShadowProxy, 'ShadowsOnly');
    assert.equal(casting.Overridden, 'Off');
    assert.doesNotMatch(text, /castShadows|renderLayerMask/);
    assert.match(run.stdout, /two-sided on 1 mesh\(es\), written as On/);
});
