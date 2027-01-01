#!/usr/bin/env node
'use strict';
// Unity demo scene -> GameEngine .scene converter (v1: static meshes only).
//
// Input:  an extracted .unitypackage dir (<guid>/pathname + <guid>/asset),
//         a .unity scene inside it, and a target project dir containing an
//         AssetDatabase.assetdb whose imported FBX files correspond (by
//         filename stem, case-insensitive) to the package's FBX assets.
// Output: a GameEngine text .scene (see Engine/Source/Scene/SceneIO.cpp)
//         with one entity per static mesh placement, hierarchy preserved
//         via [entity ... parent="..."] and LOCAL transforms (identity
//         coordinate pass-through: both engines are LH, Y-up, Z+ forward,
//         quaternions (x,y,z,w); FBX metas all use useFileScale=1
//         globalScale=1 so no unit conversion is applied).
//
// What is skipped: see Limitations in README.md.
//
// Usage:
//   unity-scene-convert --pkg <extracted-pkg-dir> --scene <scene path suffix|guid>
//                       --project <target-project-dir> [--assetdb <file>]
//                       [--unity-project <unity-project-dir>]
//                       [--out <output.scene>] [--verbose]
// (or: node src/convert.js <same flags>)

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { parseUnityYaml } = require('./unityyaml');
const skybox = require('./skybox');
const unitypackage = require('./unitypackage');
const { writeFile } = require('./write-file');
const { xxHash64 } = require('./xxhash64');
const { readUnityMesh, encodeGlb } = require('./unity-static-mesh');

// ---------------------------------------------------------------- CLI ------
function parseArgs(argv) {
    const a = { scenes: [] };
    for (let i = 2; i < argv.length; i++) {
        const k = argv[i];
        if (k === '--verbose') { a.verbose = true; continue; }
        if (k === '--no-copy-textures') { a['no-copy-textures'] = true; continue; }
        if (k === '--png') { a.png = true; continue; }
        if (k === '--json') continue; // see main
        if (!k.startsWith('--')) fail(`Unknown arg: ${k}`);
        if (k === '--scene') { a.scenes.push(argv[++i]); continue; }
        a[k.slice(2)] = argv[++i];
    }
    return a;
}
function fail(msg) { reportStop(msg); console.error('ERROR: ' + msg); process.exit(1); }

// ------------------------------------------------ machine-readable mode ----
// --json turns stdout into a JSON-lines protocol for the editor UI: progress
// objects {phase, step, total, detail} during the run, one final
// {phase:"summary", ...} object with per-scene counts, the honest-drop report,
// and the full output-file list. A run that stops gives {phase:"error", reason}
// instead of the summary. Human diagnostics stay on stderr in both modes; the
// human stats block is stdout-only and suppressed under --json.
let jsonMode = false;
let jsonStep = 0;
let jsonTotal = 0;
// The write is synchronous: the process can end right after it.
function reportStop(reason) {
    if (jsonMode) fs.writeSync(1, JSON.stringify({ phase: 'error', reason }) + '\n');
}
function progressStep(phase, detail) {
    if (jsonMode) console.log(JSON.stringify({ phase, step: ++jsonStep, total: jsonTotal, detail }));
}
// Unbounded item streams (textures staged, models seeded) count per phase so
// the editor UI can show independent tallies.
const itemCounters = new Map();
function progressItem(phase, detail) {
    if (!jsonMode) return;
    const step = (itemCounters.get(phase) || 0) + 1;
    itemCounters.set(phase, step);
    console.log(JSON.stringify({ phase, step, total: null, detail }));
}
// Info lines that belong on stdout for humans but must not corrupt the --json
// stream: route to stderr in json mode.
function logInfo(msg) { (jsonMode ? console.error : console.log)(msg); }

// Every file the conversion writes (or references as its product) is recorded
// so the summary can hand the editor an exact output list — the overwrite-
// collision check and the "Open Scene" menu are built from this.
function recordOutput(ctx, absPath, kind) {
    if (!ctx.outputSet) return; // unit-style ctx without output tracking
    const key = path.resolve(absPath);
    if (ctx.outputSet.has(key)) return;
    ctx.outputSet.add(key);
    ctx.outputs.push({ path: key, kind });
}

// ------------------------------------------------- package index -----------
function buildPackageIndex(pkgDir) {
    if (!fs.statSync(pkgDir, { throwIfNoEntry: false })?.isDirectory()) fail(`'${pkgDir}' is not a .unitypackage file and not the folder of an extracted package`);
    const byGuid = new Map();   // unityGuid -> { assetPath, dir }
    for (const entry of fs.readdirSync(pkgDir)) {
        const dir = path.join(pkgDir, entry);
        const pn = path.join(dir, 'pathname');
        if (!fs.existsSync(pn)) continue;
        const assetPath = fs.readFileSync(pn, 'utf8').split('\n')[0].trim();
        byGuid.set(entry.toLowerCase(), { assetPath, dir });
    }
    return byGuid;
}

// --------------------------------------------------- assetdb ---------------
// JSONL journal: upserts {guid,path,type}, deletes {guid,deleted:true},
// redirects {redirect_from, redirect_to}. Last write wins.
function loadAssetDb(file) {
    const byGuid = new Map();
    const redirects = new Map();
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (rec.format) continue;
        if (rec.redirect_from !== undefined) {
            if (rec.redirect_to) redirects.set(rec.redirect_from, rec.redirect_to);
            else redirects.delete(rec.redirect_from);
            continue;
        }
        if (!rec.guid) continue;
        if (rec.deleted) { byGuid.delete(rec.guid); continue; }
        byGuid.set(rec.guid, { path: rec.path || '', type: rec.type || 'Unknown' });
    }
    const resolveGuid = (g) => {
        const seen = new Set();
        while (redirects.has(g) && !seen.has(g)) { seen.add(g); g = redirects.get(g); }
        return g;
    };
    // Model index: filename stem (lowercase, no ext) -> [{guid, path}].
    // Texture index: same shape, for image assets — material texture refs are
    // resolved Unity-tex-guid -> pkg pathname stem -> engine asset, exactly
    // like meshes (the pack's textures are already imported into the project).
    const modelExts = new Set(['.fbx', '.gltf', '.glb', '.obj']);
    const texExts = new Set(['.tga', '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.psd', '.exr', '.bmp']);
    const byStem = new Map();
    const texByStem = new Map();
    const texByNormStem = new Map(); // normalized stem (alnum only) -> candidates
    for (const [guid, rec] of byGuid) {
        const ext = path.extname(rec.path).toLowerCase();
        const stem = path.basename(rec.path, path.extname(rec.path)).toLowerCase();
        if (modelExts.has(ext)) {
            if (!byStem.has(stem)) byStem.set(stem, []);
            byStem.get(stem).push({ guid: resolveGuid(guid), path: rec.path });
        } else if (texExts.has(ext)) {
            const entry = { guid: resolveGuid(guid), path: rec.path };
            if (!texByStem.has(stem)) texByStem.set(stem, []);
            texByStem.get(stem).push(entry);
            // The project's imported texture filenames don't always match the
            // pack's (Unity's importer collapses separators: Wood_Floor_Boards ->
            // WoodFloorBoards). A normalized (alphanumeric-only) index recovers
            // these; exact match is tried first so it only kicks in on a miss.
            const norm = stem.replace(/[^a-z0-9]/g, '');
            if (!texByNormStem.has(norm)) texByNormStem.set(norm, []);
            texByNormStem.get(norm).push(entry);
        }
    }
    return { byGuid, byStem, texByStem, texByNormStem, resolveGuid };
}

// --------------------------------------------- unity file structures -------
// The components that the engine scene goes without: class id -> the kind of the report, and the reason. The report names
// each object of the scene that has one and is on. Must match SkippedComponents.cs.
const kSkippedComponents = {
    218: ['terrain.leftOut', 'a terrain is not converted, so its ground is missing, with the trees and details on it, if it has any'],
    137: ['mesh.skinned', 'a skinned mesh is not converted, so a character, a cloth or another moving model is missing'],
    198: ['particles.leftOut', 'a particle system is not converted'],
    96: ['renderer.leftOut', 'a trail is not converted'],
    102: ['renderer.leftOut', 'a text in the scene is not converted'],
    120: ['renderer.leftOut', 'a line is not converted'],
    212: ['renderer.leftOut', 'a sprite is not converted'],
    227: ['renderer.leftOut', 'a billboard is not converted'],
    2083052967: ['particles.leftOut', 'a visual effect is not converted'],
    20: ['camera.leftOut', 'a camera is not converted'],
    54: ['component.leftOut', 'a Rigidbody is not converted'],
    64: ['component.leftOut', 'a MeshCollider is not converted'],
    65: ['component.leftOut', 'a BoxCollider is not converted'],
    82: ['component.leftOut', 'an AudioSource is not converted'],
    95: ['component.leftOut', 'an Animator is not converted'],
    111: ['component.leftOut', 'an Animation is not converted'],
    135: ['component.leftOut', 'a SphereCollider is not converted'],
    136: ['component.leftOut', 'a CapsuleCollider is not converted'],
    143: ['component.leftOut', 'a CharacterController is not converted'],
    154: ['component.leftOut', 'a TerrainCollider is not converted'],
    182: ['component.leftOut', 'a WindZone is not converted'],
    215: ['component.leftOut', 'a ReflectionProbe is not converted'],
    220: ['component.leftOut', 'a LightProbeGroup is not converted'],
};
const isSkipped = classId => Object.hasOwn(kSkippedComponents, classId);
const WANTED = new Set(['1', '4', '224', '23', '33', '1001', '108', '205', '199', '114', '104', '43', '21', '28', ...Object.keys(kSkippedComponents)]);
const BUILTIN_MESHES = { '10202': 'Cube', '10207': 'Sphere', '10208': 'Capsule', '10209': 'Plane' };
const PLANE_SIZE = 10; // units of the source plane along X and Z; the engine's plane is 1 x 1
const UNSUPPORTED_BUILTIN_MESHES = { '10206': 'Cylinder', '10210': 'Quad' };
// Unity ships default meshes in two builtin bundles; their guids are fixed.
const BUILTIN_GUIDS = new Set(['0000000000000000e000000000000000', '0000000000000000f000000000000000']);

const stats = {
    prefabInstancesExpanded: 0,
    directMeshFilters: 0,
    skippedInactive: 0,
    skippedBuiltinUnsupported: 0,
    lodGroups: 0,
    fbxSubPartNodes: 0,
    modTargetFallbacks: 0,
    modTargetConflicts: 0,
    materialOverridesBound: 0,
    droppedMaterialOverrides: 0,
    droppedDeepTrsOverrides: 0,
    droppedDeepPropOverrides: 0,
    droppedDeepActiveDisables: 0,
    unresolvedPrefabSources: 0,
    unresolvedFatherLinks: 0,
};
const warnings = [];
function warn(msg, verbose) {
    warnings.push(msg);
    if (verbose) console.error('WARN: ' + msg);
}

// Recognized-but-dropped Unity settings: things the converter understood in the
// source but did NOT carry into the engine scene (a Unity volume grade with no
// engine mapping, a sub-setting of a partially-translated component, ...). These
// are collected separately from generic warnings so the final report can print
// an honest "what didn't carry over" summary UNCONDITIONALLY — silently dropping
// authored intent is the converter's worst failure mode. `kind` groups the line
// in the report; `detail` is the human-readable specifics; `count` is how many
// objects, assets or settings the line is about. A line about parts that are left out has `parts` as well, the two
// halves of its detail: `where`, the paths of the first ones and the number of the others, and `reason`.
const droppedSettings = [];
function noteDropped(kind, detail, verbose, count = 1, parts = {}) {
    droppedSettings.push({ kind, detail, count, parts });
    if (verbose) console.error(`DROP: ${kind}: ${detail}`);
}

// What each kind means for the scene (content that is missing, content that is changed, or a note), and the words that
// a user reads for it. The report has the kinds in this order. Must match ReportKinds.cs.
const kReportKinds = {
    'terrain.leftOut': ['missing', 'Terrains'],
    'prefab.leftOut': ['missing', 'Prefabs'],
    'mesh.leftOut': ['missing', 'Meshes'],
    'mesh.skinned': ['missing', 'Skinned meshes'],
    'renderer.embeddedSource': ['missing', 'Meshes and materials stored in a scene or a prefab'],
    'mesh.hidden': ['missing', 'Hidden meshes'],
    'material.leftOut': ['missing', 'Materials'],
    'texture.leftOut': ['missing', 'Textures'],
    'volume.leftOut': ['missing', 'Volume profiles'],
    'light.leftOut': ['missing', 'Spot and area lights'],
    'particles.leftOut': ['missing', 'Particle systems and visual effects'],
    'renderer.leftOut': ['missing', 'Lines, trails, sprites, billboards, and texts'],
    'camera.leftOut': ['missing', 'Cameras'],
    'mesh.defaultMaterials': ['changed', 'Default materials'],
    'material': ['changed', 'Material settings'],
    'lodGroup.levelMaterial': ['changed', 'Materials of later levels of detail'],
    'lodGroup.leftOut': ['changed', 'Level of detail groups'],
    'prefab.override': ['changed', 'Changes of prefab instances'],
    'prefab.reference': ['changed', 'References in prefab files'],
    'volume grade': ['changed', 'Post-processing settings'],
    'renderer.shadowCasting': ['changed', 'Two-sided shadows'],
    'lodGroup.laterLevels': ['note', 'Meshes of later levels of detail'],
    'component.leftOut': ['note', 'Components without a counterpart'],
    'script.leftOut': ['note', 'Scripts'],
};

// The entries of the report, each line once: missing content first, then changed content, then notes.
function reportEntries() {
    const linesByKind = new Map(Object.keys(kReportKinds).map(kind => [kind, new Map()]));
    for (const { kind, detail, count, parts } of droppedSettings) {
        if (!linesByKind.has(kind)) throw new Error(`kReportKinds has no line for the kind ${kind}`);
        linesByKind.get(kind).set(detail, { count, parts });
    }
    return [...linesByKind].flatMap(([kind, lines]) => [...lines.keys()].sort().map(detail => {
        const [effect, title] = kReportKinds[kind], { count, parts } = lines.get(detail);
        return { kind, effect, title, count, detail, ...parts };
    }));
}

// Parts of the source that the scene goes without, because they cannot be converted. One bad part never stops the
// scene: it is left out, and the report names it by its path with the reason. Parts with one reason share a line.
// Several objects can have one path, so an object is counted by its `id`, once for each reason.
const leftOutParts = new Map(); // JSON [kind, reason] -> Map of the id of a part -> its path
function noteLeftOut(kind, where, reason, id = where) {
    const key = JSON.stringify([kind, reason]);
    if (!leftOutParts.has(key)) leftOutParts.set(key, new Map());
    leftOutParts.get(key).set(id, where);
}
function reportLeftOutParts(verbose) {
    const kNamedPaths = 5;
    for (const [key, parts] of leftOutParts) {
        const [kind, reason] = JSON.parse(key), partsByPath = new Map();
        for (const where of parts.values()) partsByPath.set(where, (partsByPath.get(where) ?? 0) + 1);
        const named = [...partsByPath].slice(0, kNamedPaths), more = named.reduce((rest, [, count]) => rest - count, parts.size);
        const names = named.map(([where, count]) => count > 1 ? `${where} x ${count}` : where).join(', ');
        const where = `${names}${more ? ` and ${more} more` : ''}`;
        noteDropped(kind, `${where}: ${reason}`, verbose, parts.size, { where, reason });
    }
    leftOutParts.clear();
}
// The reason of a bad part. A fault of the machine, such as a full disk, is not one and stops the run.
function reasonOf(err) {
    if (err?.syscall) throw err;
    return err.constructor !== Error ? `Fault of the converter, please report it: ${err.message}` : err.message;
}

// The file with the data of an asset. Missing data is a bad part, so it is checked here: a later error of the file
// system is a fault of the machine.
function assetFile(entry) {
    const file = path.join(entry.dir, 'asset');
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('the package has no data for the file');
    return file;
}
const readAsset = (entry, encoding) => fs.readFileSync(assetFile(entry), encoding);

// Copies the data of an asset into the project. A copy that stops leaves no part of the file: the next run takes a
// file that is there for whole.
function copyAsset(entry, dest) {
    if (fs.existsSync(dest)) return;
    const source = assetFile(entry);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { fs.copyFileSync(source, dest); }
    catch (err) { fs.rmSync(dest, { force: true }); throw err; }
}

// Converts an asset, or returns null and names `where` in the report. The reason is kept: the next object or scene
// that uses the asset is named too, and nothing reads the asset again.
function convertOrLeaveOut(ctx, asset, kind, where, convert, id = where) {
    const broken = ctx.brokenAssets ||= new Map();
    if (!broken.has(asset)) {
        try { return convert(); }
        catch (err) { broken.set(asset, reasonOf(err)); }
    }
    noteLeftOut(kind, where, broken.get(asset), id);
    return null;
}

// Unity's Tonemapping override -> the engine's look, by the mode's integer (URP and
// HDRP share 0..2; HDRP adds Custom and External). The engine never carries a
// source engine's operator: a mode becomes the nearest look.
//   None (0)      -> Neutral: the nearest look that does not clip (identity below 0.76)
//   Neutral (1)   -> Neutral
//   ACES (2)      -> Filmic: the filmic look
//   Custom (3)    -> Filmic: the nearest filmic look; the toe/shoulder curve is dropped
//   External (4)  -> Neutral, the LUT dropped: the converter does not carry it
// No active override (or no mode override) is Unity's None.
const kTonemappingModeNone = 0, kTonemappingModeNeutral = 1, kTonemappingModeAces = 2,
    kTonemappingModeCustom = 3, kTonemappingModeExternal = 4;
function lookForTonemapping(tonemapping, verbose) {
    const mode = (tonemapping && tonemapping.active && typeof tonemapping.mode === 'number')
        ? tonemapping.mode : kTonemappingModeNone;
    switch (mode) {
        case kTonemappingModeNone:
        case kTonemappingModeNeutral:
            return 'Neutral';
        case kTonemappingModeAces:
            return 'Filmic';
        case kTonemappingModeCustom:
            noteDropped('volume grade', 'Tonemapping custom curve (toe/shoulder; converted as the Filmic look)', verbose);
            return 'Filmic';
        case kTonemappingModeExternal:
            noteDropped('volume grade', 'Tonemapping external LUT (converted as the Neutral look; the LUT is not carried)', verbose);
            return 'Neutral';
        default:
            noteDropped('volume grade', `Tonemapping mode ${mode} (unknown; converted as the Neutral look)`, verbose);
            return 'Neutral';
    }
}

let nodeCounter = 0;
const lodSource = require('./lod-source');
function materialGuidAt(node, slot) {
    // Legacy caller-constructed nodes can still provide a plain GUID array.
    // Resolved nodes use the authoritative slot directly, without allocating
    // their compatibility view once per emitted material domain.
    if (!node.materialRefs) return node.matGuids?.[slot] ?? null;
    const ref = node.materialRefs[slot];
    return ref && !ref.embedded ? ref.guid : null;
}
function materialGuidView(node) {
    Object.defineProperty(node, 'matGuids', { enumerable: true,
        get() { return this.materialRefs.map(ref => ref && !ref.embedded ? ref.guid : null); } });
    return node;
}
function makeNode(name) {
    return materialGuidView({
        id: 'n' + (++nodeCounter),
        name: name || '',
        active: true,
        pos: [0, 0, 0], rot: [0, 0, 0, 1], scale: [1, 1, 1],
        fatherAnchor: '0',    // anchor within owning file; resolved to .father later
        father: null,         // node id
        children: [],
        meshRef: null,        // source {guid, fileID}; fileID is always a string
        meshName: null,       // the name of the mesh in its model; a later change of the name of the object leaves it
        meshPrimitive: null,  // engine primitive name for Unity builtin meshes
        matCount: 1,          // material-part count; >1 => FBX loader split the mesh
                              // into <base>_0.._N-1 submeshes (one per material)
        materialRefs: [],     // authoritative scoped source references, in renderer slot order
        laterLevelMaterials: {}, // "<name>/<slot>" -> guid, of the levels that the model has after this mesh
        castMode: 1, receiveShadows: true, rendererEnabled: true,
        skinned: false,
        isBone: false,        // an object without a mesh in a skinned model: its place in the scene is not known
        modelPart: null,      // 'root' for the root of a model, 'part' for an object below it
        light: null,          // {type:'directional'|'point', color, intensity, range, shadows, enabled}
        urpShadowTier: null,  // UniversalAdditionalLightData tier (0/1/2 = low/med/high), if present
        skippedComponents: {}, // class id of kSkippedComponents -> is it on
        problems: [],         // [{kind, reason}]: what this object goes without, reported when it is in the scene
        order: 0,
    });
}

function cloneNode(n) {
    const c = { ...n, meshRef: n.meshRef && { ...n.meshRef }, pos: [...n.pos], rot: [...n.rot], scale: [...n.scale], materialRefs: n.materialRefs.map(ref => ref && { ...ref }),
        light: n.light && { ...n.light, color: [...n.light.color] }, skippedComponents: { ...n.skippedComponents }, problems: [...n.problems], children: [] };
    delete c.matGuids;
    materialGuidView(c);
    c.id = 'n' + (++nodeCounter);
    return c;
}

// A skinned mesh is not converted: the object goes without it, and the report names the object when the mesh is on.
function markSkinned(node, isOn = true) {
    node.skinned = true;
    node.skippedComponents[137] = isOn;
}

function assignMeshReference(node, reference, st) {
    node.meshRef = null;
    node.meshName = null;
    node.meshPrimitive = null;
    if (!reference || String(reference.fileID || '0') === '0') return;
    const fileID = String(reference.fileID);
    if (!/^-?\d+$/.test(fileID)) throw new Error(`Invalid MeshFilter fileID: ${fileID}`);
    const guid = String(reference.guid || '').toLowerCase();
    if (!guid && st?.documents.has(fileID)) {
        node.meshRef = lodSource.sourceReference(reference, st.sourceGuid, st.documents, '43');
    } else if (BUILTIN_GUIDS.has(guid) || !guid) {
        if (BUILTIN_MESHES[fileID]) node.meshPrimitive = BUILTIN_MESHES[fileID];
        else throw new Error(`Unsupported builtin MeshFilter reference: ${UNSUPPORTED_BUILTIN_MESHES[fileID] ?? fileID}`);
    } else {
        if (!/^[0-9a-f]{32}$/.test(guid)) throw new Error(`Invalid MeshFilter GUID: ${guid}`);
        node.meshRef = { guid, fileID };
    }
}

// A reference that cannot be converted leaves the object without a mesh, never with the mesh that it had before.
function bindMesh(node, reference, st) {
    node.problems = node.problems.filter(p => p.kind !== 'mesh.leftOut');
    try {
        assignMeshReference(node, reference, st);
    } catch (err) {
        node.problems.push({ kind: 'mesh.leftOut', reason: reasonOf(err) });
    }
}

function removeMesh(node) {
    node.meshRef = null;
    node.meshPrimitive = null;
    node.problems = node.problems.filter(p => p.kind !== 'mesh.leftOut');
}

// Unity's LightType: 0 spot, 1 directional, 2 point, 3 area, 4 disc. A light of another type has no counterpart yet.
// A future spot branch must route its transform through emitDirectionalQuat (world rotation as it is): a spot shines
// along +Z in both engines.
function lightType(raw) {
    const type = String(raw ?? '1');
    return type === '1' ? 'directional' : type === '2' ? 'point' : null;
}

function materialReference(node, reference, slot, st) {
    try {
        return lodSource.sourceReference(reference, st.sourceGuid, st.documents, '21');
    } catch (err) {
        node.problems.push({ kind: 'material.leftOut', reason: `slot ${slot}: ${reasonOf(err)}` });
        return null;
    }
}

const asNum = (v, dflt) => {
    const f = parseFloat(v);
    return Number.isFinite(f) ? f : dflt;
};
const truthy01 = (v) => !(v === '0' || v === 0 || v === '' || v === undefined || v === null);

function readTRS(node, t) {
    const p = t.m_LocalPosition || {}, r = t.m_LocalRotation || {}, s = t.m_LocalScale || {};
    node.pos = [asNum(p.x, 0), asNum(p.y, 0), asNum(p.z, 0)];
    node.rot = [asNum(r.x, 0), asNum(r.y, 0), asNum(r.z, 0), asNum(r.w, 1)];
    node.scale = [asNum(s.x, 1), asNum(s.y, 1), asNum(s.z, 1)];
}

// Parse Unity RenderSettings (fog + ambient + skybox) into a plain struct and
// classify the scene as day/night. Skybox handling: a builtin Skybox/Cubemap
// material now converts FAITHFULLY (resolveSceneSkybox: DDS cubemap -> equirect
// HDRI on Components::Skybox); anything else still translates the MOOD only
// (fog colour/range + a moonlight-scaled sun for night scenes), because the
// engine's alternatives are the procedural atmosphere or an equirect HDRI.
function parseRenderSettings(d) {
    const col = (c) => c ? [asNum(c.r, 0), asNum(c.g, 0), asNum(c.b, 0)] : null;
    const sky = col(d.m_AmbientSkyColor);
    const lum = (c) => c ? 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] : 1.0;
    const fogEnabled = truthy01(d.m_Fog);
    return {
        fogEnabled,
        fogColor: col(d.m_FogColor),
        fogMode: parseInt(d.m_FogMode || '1', 10),   // 1=Linear 2=Exp 3=ExpSquared
        fogStart: asNum(d.m_LinearFogStart, 0),
        fogEnd: asNum(d.m_LinearFogEnd, 300),
        fogDensity: asNum(d.m_FogDensity, 0.01),
        ambientMode: parseInt(d.m_AmbientMode || '0', 10),   // 0=Skybox 1=Trilight/Gradient 3=Flat 4=Custom
        ambientSky: sky,
        ambientEquator: col(d.m_AmbientEquatorColor),
        ambientGround: col(d.m_AmbientGroundColor),
        skyboxGuid: (d.m_SkyboxMaterial && d.m_SkyboxMaterial.guid)
            ? String(d.m_SkyboxMaterial.guid).toLowerCase() : null,
        // Night = Unity fog on + a dim ambient sky (the Synty demo night scenes
        // have deep purple ambient, luminance ~0.45; daytime sits near mid-grey).
        // This flag now also selects the punctual light anchor (moon 2k vs daylight
        // 100k lux/unit — a 50x swing; see the light emitter), not only the night
        // exposure bias, so it must survive any future deprecation of the exposure
        // consumers below.
        isNight: fogEnabled && lum(sky) < 0.6,
    };
}

// UnityEngine.Rendering.Volume's stable script GUID (URP/core RP package).
const kUrpVolumeScriptGuid = '172515602e62fb746b5d573b38a5fe58';

// Parse a URP VolumeProfile asset (YAML: one MonoBehaviour per override, its
// m_Name is the override type — "Bloom", "ColorAdjustments", ...). Returns
// { Bloom: { active, threshold, intensity, ... }, ... } keeping ONLY fields
// with m_OverrideState: 1 (un-overridden fields fall back to URP defaults,
// which the emitter must supply where they matter).
function parseVolumeProfile(text) {
    const overrides = {};
    for (const doc of text.split(/^--- !u!/m).slice(1)) {
        const name = (doc.match(/m_Name:\s*([A-Za-z]\w*)\s*$/m) || [])[1];
        if (!name || /Profile/.test(name)) continue;
        const fields = { active: !/active:\s*0\s*$/m.test(doc) };
        const re = /^\s{2}(\w+):\s*\n\s*m_OverrideState:\s*(\d)\s*\n\s*m_Value:\s*([^\n]+)/gm;
        let m;
        while ((m = re.exec(doc))) {
            if (m[2] !== '1') continue;
            const raw = m[3].trim();
            const rgb = raw.match(/\{r:\s*([-\d.eE]+),\s*g:\s*([-\d.eE]+),\s*b:\s*([-\d.eE]+)(?:,\s*a:\s*([-\d.eE]+))?/);
            const xyz = raw.match(/\{x:\s*([-\d.eE]+),\s*y:\s*([-\d.eE]+),\s*z:\s*([-\d.eE]+)(?:,\s*w:\s*([-\d.eE]+))?/);
            if (rgb) fields[m[1]] = [+rgb[1], +rgb[2], +rgb[3]];
            else if (xyz) fields[m[1]] = xyz[4] !== undefined
                ? [+xyz[1], +xyz[2], +xyz[3], +xyz[4]] : [+xyz[1], +xyz[2], +xyz[3]];
            else if (/^[-\d.eE]+$/.test(raw)) fields[m[1]] = parseFloat(raw);
            else fields[m[1]] = raw; // texture refs etc. — kept for warnings only
        }
        overrides[name] = fields;
    }
    return overrides;
}

// Flatten URP's volume-stack semantics for two parsed profiles: `over` (the
// scene's global volume) applies on top of `base` (the RP asset's
// quality-level profile — Unity 6 `m_VolumeProfile`). Per component, only
// ACTIVE components apply, and only their overrideState=1 fields
// (parseVolumeProfile already filters to those); everything else falls
// through to the layer below / URP defaults. An `active: 0` component in a
// layer applies nothing but does NOT block lower layers. The URP global
// default profile (lowest layer) stamps every field at neutral defaults, so
// it is equivalent to the emitter's built-in default assumptions and is not
// parsed.
function layerVolumeOverrides(base, over) {
    const merged = {};
    for (const n of new Set([...Object.keys(base || {}), ...Object.keys(over || {})])) {
        const b = base && base[n], o = over && over[n];
        const fields = {};
        if (b && b.active) Object.assign(fields, b);
        if (o && o.active) Object.assign(fields, o);
        fields.active = !!((b && b.active) || (o && o.active));
        merged[n] = fields;
    }
    return merged;
}

// --unity-project: pull the pipeline-level post state a .unitypackage never
// ships. From a real Unity project dir, resolve the ACTIVE URP render
// pipeline asset (QualitySettings current level -> customRenderPipeline,
// GraphicsSettings fallback), then read:
//   - the RP asset's quality-level volume profile (the layer UNDER scene
//     volumes — the demo project hangs Tonemapping(Neutral)/Bloom-HQ/Vignette
//     here, not in the scene),
//   - the renderer's ScreenSpaceAmbientOcclusion feature settings,
//   - shadow/HDR/MSAA facts (logged only).
function loadUnityProjectPipeline(projDir, verbose) {
    const readIf = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
    const qs = readIf(path.join(projDir, 'ProjectSettings', 'QualitySettings.asset'));
    const gs = readIf(path.join(projDir, 'ProjectSettings', 'GraphicsSettings.asset'));
    const guidRe = g => new RegExp(g + ':\\s*\\{fileID:\\s*\\d+,\\s*guid:\\s*([0-9a-f]{32})');

    let rpGuid = null;
    if (qs) {
        const cur = +((qs.match(/m_CurrentQuality:\s*(\d+)/) || [])[1] || 0);
        const perLevel = [...qs.matchAll(/customRenderPipeline:\s*\{fileID:\s*\d+,\s*guid:\s*([0-9a-f]{32})/g)];
        if (perLevel[cur]) rpGuid = perLevel[cur][1];
    }
    if (!rpGuid && gs) rpGuid = (gs.match(guidRe('m_CustomRenderPipeline')) || [])[1] || null;
    if (!rpGuid) { warn(`--unity-project: no active render pipeline asset found under ${projDir}`, verbose); return null; }

    // guid -> file index over Assets/**/*.asset.meta (settings assets only —
    // meshes/textures are not resolved through this path).
    const guidToFile = new Map();
    (function walk(dir) {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name.endsWith('.asset.meta')) {
                const g = ((readIf(p) || '').match(/^guid:\s*([0-9a-f]{32})/m) || [])[1];
                if (g) guidToFile.set(g, p.slice(0, -'.meta'.length));
            }
        }
    })(path.join(projDir, 'Assets'));

    const rpFile = guidToFile.get(rpGuid);
    const rpText = rpFile ? readIf(rpFile) : null;
    if (!rpText) { warn(`--unity-project: RP asset ${rpGuid} not found under Assets/`, verbose); return null; }

    const num = re => { const m = rpText.match(re); return m ? +m[1] : null; };
    const rpFacts = {
        assetPath: path.relative(projDir, rpFile).replace(/\\/g, '/'),
        supportsHdr: num(/m_SupportsHDR:\s*(\d+)/),
        msaa: num(/m_MSAA:\s*(\d+)/),
        renderScale: num(/m_RenderScale:\s*([\d.]+)/),
        shadowDistance: num(/m_ShadowDistance:\s*([\d.]+)/),
        cascadeCount: num(/m_ShadowCascadeCount:\s*(\d+)/),
        mainShadowRes: num(/m_MainLightShadowmapResolution:\s*(\d+)/),
        additionalShadowsSupported: num(/m_AdditionalLightShadowsSupported:\s*(\d+)/),
        additionalShadowAtlas: num(/m_AdditionalLightsShadowmapResolution:\s*(\d+)/),
        softShadows: num(/m_SoftShadowsSupported:\s*(\d+)/),
        softShadowQuality: num(/m_SoftShadowQuality:\s*(\d+)/),
    };

    let rpVolumeOverrides = null;
    const volGuid = (rpText.match(guidRe('m_VolumeProfile')) || [])[1];
    const volFile = volGuid && guidToFile.get(volGuid);
    if (volFile) {
        rpVolumeOverrides = parseVolumeProfile(readIf(volFile) || '');
        if (verbose) console.error(`pipeline volume profile: ${path.basename(volFile)} -> `
            + Object.keys(rpVolumeOverrides).join(', '));
    }

    // Renderer data -> SSAO feature. The script guid is URP's stable id for
    // the ScreenSpaceAmbientOcclusion renderer feature.
    let ssao = null, renderingMode = null;
    const rdGuid = (rpText.match(/m_RendererDataList:\s*\r?\n\s*-\s*\{fileID:\s*\d+,\s*guid:\s*([0-9a-f]{32})/) || [])[1];
    const rdFile = rdGuid && guidToFile.get(rdGuid);
    if (rdFile) {
        const rd = readIf(rdFile) || '';
        renderingMode = +((rd.match(/m_RenderingMode:\s*(\d+)/) || [])[1] || 0);
        const kSsaoScriptGuid = 'f62c9c65cf3354c93be831c8bc075510';
        const feat = rd.split(/^--- /m).find(b => b.includes(kSsaoScriptGuid));
        if (feat) {
            const fnum = re => { const m = feat.match(re); return m ? +m[1] : null; };
            ssao = {
                enabled: fnum(/m_Active:\s*(\d+)/) === 1,
                intensity: fnum(/\n\s*Intensity:\s*([\d.eE+-]+)/),
                radius: fnum(/\n\s*Radius:\s*([\d.eE+-]+)/),
                directLightingStrength: fnum(/\n\s*DirectLightingStrength:\s*([\d.eE+-]+)/),
            };
        }
    }

    console.error(`Pipeline: ${rpFacts.assetPath} — shadows ${rpFacts.shadowDistance}m/${rpFacts.cascadeCount} cascades/`
        + `${rpFacts.mainShadowRes}px main, addl shadows ${rpFacts.additionalShadowsSupported ? rpFacts.additionalShadowAtlas + 'px' : 'off'}, `
        + `soft ${rpFacts.softShadows ? 'on(q' + rpFacts.softShadowQuality + ')' : 'off'}, HDR ${rpFacts.supportsHdr ? 'on' : 'off'}, `
        + `MSAA ${rpFacts.msaa}x, scale ${rpFacts.renderScale}`
        + (renderingMode !== null ? `, renderingMode ${renderingMode}` : '')
        + (ssao ? `, SSAO ${ssao.enabled ? `i=${ssao.intensity} r=${ssao.radius}` : 'off'}` : ''));

    return { rpFacts, rpVolumeOverrides, ssao, renderingMode };
}

// True when a URP wheel value (x, y, z, w) is neutral: unit colour, zero offset.
function isIdentityWheel(v) {
    if (!Array.isArray(v)) return true;
    return Math.abs(v[0] - 1) < 1e-4 && Math.abs(v[1] - 1) < 1e-4
        && Math.abs(v[2] - 1) < 1e-4 && Math.abs(v[3] || 0) < 1e-4;
}

// Minimal PNG decoder for ColorLookup LUT strips. Scope: 8/16-bit truecolor
// (color types 2 RGB / 6 RGBA), non-interlaced — the shape every Unity LUT
// strip authoring flow produces (the texture must be imported sRGB-off and
// uncompressed for URP to accept it). Everything else throws; the caller
// converts the message into an honest drop note. Kept dependency-free so the
// C# twin (Png.cs) can mirror it byte-for-byte.
function decodePng(buf) {
    if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47)
        throw new Error('not a PNG');
    let w = 0, h = 0, bitDepth = 0, colorType = 0;
    const idat = [];
    let off = 8;
    while (off + 8 <= buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.toString('latin1', off + 4, off + 8);
        const data = buf.subarray(off + 8, off + 8 + len);
        if (type === 'IHDR') {
            if (data.length < 13) throw new Error('truncated PNG chunk');
            w = data.readUInt32BE(0);
            h = data.readUInt32BE(4);
            bitDepth = data[8];
            colorType = data[9];
            if (data[12] !== 0) throw new Error('interlaced PNG not supported');
            if (colorType !== 2 && colorType !== 6) throw new Error(`PNG color type ${colorType} not supported (need truecolor RGB/RGBA)`);
            if (bitDepth !== 8 && bitDepth !== 16) throw new Error(`PNG bit depth ${bitDepth} not supported`);
            // Hostile-input bound: LUT strips are at most 256^3 (65536x256).
            // Also what makes the inflate cap below trustworthy.
            if (w > 65536 || h > 256) throw new Error(`PNG dimensions ${w}x${h} not supported (LUT strips are at most 65536x256)`);
        } else if (type === 'IDAT') idat.push(data);
        else if (type === 'IEND') break;
        off += 12 + len; // len + type + crc (crc not verified; zlib integrity covers the pixels)
    }
    if (!w || !h || idat.length === 0) throw new Error('missing IHDR/IDAT');
    const channels = colorType === 6 ? 4 : 3;
    const bpp = channels * (bitDepth >> 3);
    const stride = w * bpp;
    // Inflate is capped at the byte count the (bounded) IHDR declares, so a
    // crafted zlib bomb cannot balloon past the strip's own size. ALL inflate
    // failures (bomb overflow, corrupt stream) normalize to one fixed string:
    // the underlying zlib message differs per runtime, and the resulting drop
    // note is byte-compared against the C# twin.
    let raw;
    try {
        raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: h * (stride + 1) });
    } catch {
        throw new Error('PNG inflate failed');
    }
    if (raw.length < h * (stride + 1)) throw new Error('truncated PNG pixel data');
    // Un-filter (spec filters 0-4). Recon works on BYTES regardless of depth.
    const px = Buffer.alloc(h * stride);
    for (let y = 0; y < h; y++) {
        const f = raw[y * (stride + 1)];
        const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
        const outAt = y * stride, prevAt = outAt - stride;
        for (let x = 0; x < stride; x++) {
            const a = x >= bpp ? px[outAt + x - bpp] : 0;
            const b = y > 0 ? px[prevAt + x] : 0;
            const c = x >= bpp && y > 0 ? px[prevAt + x - bpp] : 0;
            let v = line[x];
            if (f === 1) v += a;
            else if (f === 2) v += b;
            else if (f === 3) v += (a + b) >> 1;
            else if (f === 4) {
                const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
                v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            } else if (f !== 0) throw new Error(`bad PNG filter ${f}`);
            px[outAt + x] = v & 0xff;
        }
    }
    return { width: w, height: h, channels, bitDepth, px };
}

// [r,g,b] in 0..1 at (x, y) where y is a PNG ROW (file order, top row first).
function pngTexel(img, x, y) {
    const bytes = img.bitDepth >> 3;
    const base = (y * img.width + x) * img.channels * bytes;
    const read = img.bitDepth === 8
        ? (i) => img.px[base + i] / 255
        : (i) => ((img.px[base + i * 2] << 8) | img.px[base + i * 2 + 1]) / 65535;
    return [read(0), read(1), read(2)];
}

// URP ColorLookup 2D strip -> Resolve-style .cube 3D LUT, exact texel carry
// (no resampling, no color-space transform — the strip is authored sRGB-off;
// the title names sRGB display, so the asset gets the Rec.709 / sRGB input
// encoding, which reproduces URP's sRGB wrap at sample time).
// Strip layout per core Color.hlsl ApplyLut2D/GetLutStripValue:
// size = texture height, slices tiled along x indexed by BLUE (each slice
// `size` wide), RED along x within a slice, GREEN along v. GPU v=0 is the
// texture's BOTTOM row = the PNG's LAST file row (PNG stores the top row
// first), so green flips against file rows.
function bakeLookupCubeLut(img, file) {
    const size = img.height;
    const lines = ['TITLE "URP ColorLookup strip transcode, sRGB display (unity-scene-convert)"',
        `LUT_3D_SIZE ${size}`];
    for (let b = 0; b < size; b++)
        for (let g = 0; g < size; g++)
            for (let r = 0; r < size; r++) { // red fastest per .cube spec
                const t = pngTexel(img, b * size + r, size - 1 - g);
                lines.push(`${t[0].toFixed(6)} ${t[1].toFixed(6)} ${t[2].toFixed(6)}`);
            }
    writeFile(file, lines.join('\n') + '\n');
}

// -------- Unity colour-grade wheels -> native ColorGradeEffect bands --------
//
// The engine's ColorGradeEffect is a unified three-way corrector graded in an
// ACEScct-shaped LOG space: each band carries an RGB *chroma offset* (0 = neutral)
// plus a *master lightness* (0 = neutral), summed in the log domain and scaled by
// the shader's kGradeOffsetScale (0.5) at the band peak (hdr_color_fx.frag /
// ColorGradeParamsUBO.h). Unity's SMH/LGG wheels are per-channel operators on
// (mostly) linear light; we transfer them into that log-offset band model instead
// of baking a tonemap-coupled .cube LUT.
//
// Common currency = the log-multiply identity: a linear multiply by k is an ADD of
// log2(k)/kGradeEncSlope on the encoded axis (EncodeGradeLog body =
// (log2(x)+9.72)/17.52). Pre-dividing by the shader's 0.5 offset scale yields the
// stored wheel-space offset. Splitting per-channel offsets into their mean (=master
// lightness) + zero-mean remainder (=chroma) is exactly the native band's
// (Lightness, Color) decomposition, so an all-neutral wheel is a bit-exact no-op.
const kGradeEncSlope = 17.52;    // EncodeGradeLog body denominator (ACEScct/ACEScc)
const kGradeOffsetScale = 0.5;   // hdr_color_fx.frag kGradeOffsetScale
const kGradeMidGrey = 0.18;      // exposed mid-grey == the engine's log pivot
const kGradeOffsetClamp = 1.0;   // keep wheel-space offsets sane (|offset| <= 1)
const kRec709Luma = [0.2126729, 0.7151522, 0.0721750]; // Unity ColorUtils.Luminance

// A per-channel effective LINEAR multiplier (neutral = [1,1,1]) -> native band
// { color:[r,g,b] chroma offset, lightness master }. Exact for genuine multiplies
// (SMH, LGG gain); additive (lift) and power (gamma) operators are linearised to
// their mid-grey-referenced multiplier before this call.
function bandFromMultiplier(m) {
    const o = m.map(v => Math.log2(Math.max(v, 1e-6)) / kGradeEncSlope / kGradeOffsetScale);
    const master = (o[0] + o[1] + o[2]) / 3;
    const clamp = v => Math.max(-kGradeOffsetClamp, Math.min(kGradeOffsetClamp, v));
    return { color: o.map(v => clamp(v - master)), lightness: clamp(master) };
}

// URP core ColorUtils.PrepareShadowsMidtonesHighlights (verbatim): sRGB->linear on
// the wheel colour, +w (x4 when positive), clamp at 0. Per-channel MULTIPLIER
// (neutral (1,1,1) since GammaToLinear(1)=1, w=0). srgbToLinear == GammaToLinearSpace
// for the [0,1] wheel colours Unity's picker produces.
function prepSmhWheel(v) {
    const a = Array.isArray(v) ? v : [1, 1, 1, 0];
    const w = (a[3] || 0) * ((a[3] || 0) < 0 ? 1 : 4);
    return [0, 1, 2].map(i => Math.max(srgbToLinear(a[i]) + w, 0));
}

// URP core ColorUtils.PrepareLiftGammaGain (verbatim). Produces ASC-CDL SOP:
// gain = per-channel slope (multiply), lift = per-channel offset (add), gamma =
// per-channel power exponent (already inverted -> out = in^gamma). Wheel .w is the
// master slider. Neutrals: lift 0, gamma 1, gain 1.
function prepLiftGammaGain(liftV, gammaV, gainV) {
    const lum = v => kRec709Luma[0] * v[0] + kRec709Luma[1] * v[1] + kRec709Luma[2] * v[2];
    const la = Array.isArray(liftV) ? liftV : [1, 1, 1, 0];
    const ga = Array.isArray(gammaV) ? gammaV : [1, 1, 1, 0];
    const na = Array.isArray(gainV) ? gainV : [1, 1, 1, 0];
    let lift = [srgbToLinear(la[0]) * 0.15, srgbToLinear(la[1]) * 0.15, srgbToLinear(la[2]) * 0.15];
    const lumL = lum(lift), lw = la[3] || 0;
    lift = lift.map(v => v - lumL + lw);
    let gamma = [srgbToLinear(ga[0]) * 0.8, srgbToLinear(ga[1]) * 0.8, srgbToLinear(ga[2]) * 0.8];
    const lumG = lum(gamma), gw = (ga[3] || 0) + 1;
    gamma = gamma.map(v => 1 / Math.max(v - lumG + gw, 1e-3));
    let gain = [srgbToLinear(na[0]) * 0.8, srgbToLinear(na[1]) * 0.8, srgbToLinear(na[2]) * 0.8];
    const lumN = lum(gain), nw = (na[3] || 0) + 1;
    gain = gain.map(v => v - lumN + nw);
    return { lift, gamma, gain };
}

// Unity ShadowsMidtonesHighlights -> three native bands (multiply -> log-offset).
function smhToBands(smh) {
    return {
        shadows: bandFromMultiplier(prepSmhWheel(smh.shadows)),
        midtones: bandFromMultiplier(prepSmhWheel(smh.midtones)),
        highlights: bandFromMultiplier(prepSmhWheel(smh.highlights)),
    };
}

// EncodeGradeLog mirror (ColorGradeParamsUBO.h / hdr_color_fx.frag): ACEScct-shaped
// linear toe + log2 body mapping exposed-linear -> the engine's encoded grade axis.
function encodeGradeLog(x) {
    return x <= 0.0078125 ? x * 10.5402 + 0.0729
                          : (Math.log2(Math.max(x, 1e-10)) + 9.72) / kGradeEncSlope;
}

// Unity SMH band limits -> native ColorGradeEffect band limits.
//
// Domain honesty: URP's shadowsStart/End + highlightsStart/End are smoothstep
// edges over LINEAR luminance of the graded color (LutBuilderHdr.shader:
// "luma = Luminance(colorLinear)" feeding the _ShaMidHiLimits smoothstep pair);
// URP defaults shadows 0->0.3, highlights 0.55->1. The native corrector's limits
// are smoothstep edges over ENCODED-LOG luminance (hdr_color_fx.frag
// GradeLogSpace), both anchored at exposed mid-grey 0.18. EncodeGradeLog is
// monotonic, so mapping each edge through it lands the band boundaries (the 0/1
// weight points) at the same linear luminance in both engines. Two residuals,
// accepted: the in-between smoothstep ramp is traversed in log rather than
// linear luminance (broader in linear terms), and the engine takes luma AFTER
// encoding (luma-of-encode <= encode-of-luma for chromatic colors; exact for
// greys). Emitted whenever SMH is live — Unity's DEFAULT limits land at
// non-default native values (e.g. highlightsStart 0.55 linear -> ~0.51 encoded
// vs the native default 0.45), which is exactly the URP band placement.
function smhLimitsToNative(smh) {
    const enc = v => Math.min(Math.max(encodeGradeLog(Math.max(v, 0)), 0), 1);
    return {
        shadowsStart: enc(smh.shadowsStart ?? 0),
        shadowsEnd: enc(smh.shadowsEnd ?? 0.3),
        highlightsStart: enc(smh.highlightsStart ?? 0.55),
        highlightsEnd: enc(smh.highlightsEnd ?? 1),
    };
}

// Unity LiftGammaGain -> three native bands via ASC CDL. Gain(slope)->Highlights is
// an exact multiply. Lift(offset)->Shadows and Gamma(power)->Midtones are linearised
// to their mid-grey-referenced effective multiplier (lift: 1 + lift/mid; gamma:
// mid^(exp-1)) so hue / master / band-placement transfer faithfully; the distinct
// additive/power response curves collapse into the offset-only band (an A/B
// refinement, and inert for every shipped Synty pack -- none author LGG).
function lggToBands(lgg) {
    const p = prepLiftGammaGain(lgg.lift, lgg.gamma, lgg.gain);
    const liftMul = p.lift.map(v => 1 + v / kGradeMidGrey);
    const gammaMul = p.gamma.map(e => Math.pow(kGradeMidGrey, e - 1));
    return {
        shadows: bandFromMultiplier(liftMul),    // Lift  -> Shadows
        midtones: bandFromMultiplier(gammaMul),  // Gamma -> Midtones
        highlights: bandFromMultiplier(p.gain),  // Gain  -> Highlights
    };
}

// Compose two band sets. Both are log-domain offsets, so per-channel addition is
// the correct composition when a volume authors BOTH SMH and LGG.
function addBands(a, b) {
    const add = (x, y) => ({
        color: [x.color[0] + y.color[0], x.color[1] + y.color[1], x.color[2] + y.color[2]],
        lightness: x.lightness + y.lightness,
    });
    return {
        shadows: add(a.shadows, b.shadows),
        midtones: add(a.midtones, b.midtones),
        highlights: add(a.highlights, b.highlights),
    };
}

function bandsAreNeutral(bands, eps = 1e-5) {
    const n = b => Math.abs(b.color[0]) < eps && Math.abs(b.color[1]) < eps
        && Math.abs(b.color[2]) < eps && Math.abs(b.lightness) < eps;
    return n(bands.shadows) && n(bands.midtones) && n(bands.highlights);
}

// Native ColorGradeEffect band lines. Schema keys (BuiltInSceneSchemas.cpp): split
// vector as <band>ColorR/G/B + <band>Lightness. Zero channels are omitted (schema
// default is 0), keeping the emitted block to the values that actually carry.
function emitColorGradeBandLines(bands) {
    const L = [];
    const eps = 1e-5;
    const emit = (name, b) => {
        if (Math.abs(b.color[0]) >= eps) L.push(`ColorGradeEffect.${name}ColorR = ${fmtF(b.color[0])}`);
        if (Math.abs(b.color[1]) >= eps) L.push(`ColorGradeEffect.${name}ColorG = ${fmtF(b.color[1])}`);
        if (Math.abs(b.color[2]) >= eps) L.push(`ColorGradeEffect.${name}ColorB = ${fmtF(b.color[2])}`);
        if (Math.abs(b.lightness) >= eps) L.push(`ColorGradeEffect.${name}Lightness = ${fmtF(b.lightness)}`);
    };
    emit('shadows', bands.shadows);
    emit('midtones', bands.midtones);
    emit('highlights', bands.highlights);
    return L;
}

// ---------------------------------------------------- binary FBX nodes ----
// One FBX has several objects when a prop has parts (a jewellery box with a lid, a chandelier with arms), levels or colliders. The scanner
// reads the table of the objects, so that the converter makes one object for each of them, with the name, the parent and the transform
// that the source shows. The engine's loader names a mesh after its geometry or its object, and places it in the same way.
const kFbxCmToMeters = 0.01;          // Synty FBX author in centimetres (ufbx unit_meters)
const FBX_COLLIDER_RE = /(^UCX_|^UBX_|^USP_|^UCP_|collider$|collision$)/i;
const SKIN_IN_TEXT_FBX_RE = /^\s*Deformer:.*"Skin"/m;
const fbxNodeCache = new Map();       // folder of the asset -> scan

function parseFbxBinary(buf) {
    if (buf.toString('latin1', 0, 20) !== 'Kaydara FBX Binary  ') return null; // ASCII/other
    const version = buf.readUInt32LE(23);
    const big = version >= 7500;
    const nullLen = big ? 25 : 13;
    // Unlike the other reads, toString takes a range that ends after the file.
    const readText = (encoding, from, length) => {
        if (from + length > buf.length) throw new RangeError('a text ends after the file');
        return buf.toString(encoding, from, from + length);
    };
    function readNode(off) {
        const endOffset = big ? Number(buf.readBigUInt64LE(off)) : buf.readUInt32LE(off);
        const numProps = big ? Number(buf.readBigUInt64LE(off + 8)) : buf.readUInt32LE(off + 4);
        const nameLen = buf.readUInt8(big ? off + 24 : off + 12);
        let p = (big ? off + 25 : off + 13);
        const name = readText('latin1', p, nameLen);
        p += nameLen;
        if (endOffset === 0) return null;
        const props = [];
        let q = p;
        for (let i = 0; i < numProps; i++) {
            const t = String.fromCharCode(buf.readUInt8(q)); q += 1;
            switch (t) {
                case 'Y': props.push(buf.readInt16LE(q)); q += 2; break;
                case 'C': props.push(!!buf.readUInt8(q)); q += 1; break;
                case 'I': props.push(buf.readInt32LE(q)); q += 4; break;
                case 'F': props.push(buf.readFloatLE(q)); q += 4; break;
                case 'D': props.push(buf.readDoubleLE(q)); q += 8; break;
                case 'L': props.push(buf.readBigInt64LE(q)); q += 8; break;
                case 'S': case 'R': {
                    const n = buf.readUInt32LE(q); q += 4;
                    props.push(t === 'S' ? readText('utf8', q, n) : null);
                    q += n; break;
                }
                case 'f': case 'd': case 'l': case 'i': case 'b': {
                    const n = buf.readUInt32LE(q), enc = buf.readUInt32LE(q + 4), clen = buf.readUInt32LE(q + 8);
                    q += 12;
                    props.push(null);
                    q += enc === 1 ? clen : n * ({ f: 4, d: 8, l: 8, i: 4, b: 1 })[t];
                    break;
                }
                default: return null;
            }
        }
        const children = [];
        let pp = p;
        // Skip the property block by advancing to the nested-record region.
        pp = q;
        while (pp < endOffset - nullLen + 1 && pp < endOffset) {
            const c = readNode(pp);
            if (!c) { pp += nullLen; break; }
            children.push(c);
            pp = c.end;
        }
        return { name, props, children, end: endOffset };
    }
    const roots = [];
    let off = 27;
    while (off < buf.length) {
        const n = readNode(off);
        if (!n) break;
        roots.push(n);
        off = n.end;
        if (['Objects', 'Connections', 'GlobalSettings'].every(k => roots.some(r => r.name === k))) break;
    }
    return { version, roots };
}

// The axes of each FBX rotation order, by its number: the first one turns first.
const FBX_ROTATION_ORDERS = ['xyz', 'xzy', 'yzx', 'yxz', 'zxy', 'zyx'];
const fbxQuat = (angles, order = 'xyz') => Array.from(order).reduce((rot, axis) => {
    const i = 'xyz'.indexOf(axis), half = angles[i] * Math.PI / 360, turn = [0, 0, 0, Math.cos(half)];
    turn[i] = Math.sin(half);
    return qMul(turn, rot);
}, [0, 0, 0, 1]);

// The transform of an object of an FBX, in the units of the file: { pos, rot, scale, pivot }. The engine moves an object to its pivot when
// it turns and scales about the same point; `pivot` is that point, and zero for another object. The children are measured from it.
function readFbxTransform(p70) {
    const props = key => p70?.children.find(c => c.props[0] === key)?.props;
    const vec3 = (key, fallback = 0) => [4, 5, 6].map(i => Number.isFinite(props(key)?.[i]) ? props(key)[i] : fallback);
    const turnPivot = vec3('RotationPivot'), scalePivot = vec3('ScalingPivot'), scaleOffset = vec3('ScalingOffset'), scale = vec3('Lcl Scaling', 1);
    const move = vec3('Lcl Translation'), turnOffset = vec3('RotationOffset');
    const rot = qMul(qMul(fbxQuat(vec3('PreRotation')), fbxQuat(vec3('Lcl Rotation'), FBX_ROTATION_ORDERS[props('RotationOrder')?.[4]])), conj(fbxQuat(vec3('PostRotation'))));
    const isOnePivot = turnPivot.reduce((sum, value, i) => sum + Math.abs(value - scalePivot[i]), 0) <= 1e-3;
    const pivot = isOnePivot ? turnPivot : [0, 0, 0];
    const inner = qRotate(rot, turnPivot.map((value, i) => scaleOffset[i] + scalePivot[i] - value + scale[i] * (pivot[i] - scalePivot[i])));
    return { pos: move.map((value, i) => value + turnOffset[i] + turnPivot[i] + inner[i]), rot, scale, pivot };
}

// Returns { meshes: [{ id, name, meshName, geometry, isSkinned }], objects: [{ id, name, parent,
// mesh, place }], isSkinned, hasAllMeshes }: the mesh-bearing nodes of an FBX, where meshName is the name that the engine gives to the
// mesh: that of the geometry, or of the first node with it. `objects` are all nodes, also those without a mesh, for which `mesh` is false; `place` is
// the transform in the parent, in the frame of the engine. An FBX that is ASCII or unreadable has no `objects` and no meshes.
function scanFbxMeshNodes(entry) {
    if (fbxNodeCache.has(entry.dir)) return fbxNodeCache.get(entry.dir);
    const scan = readFbxMeshNodes(assetFile(entry));
    fbxNodeCache.set(entry.dir, scan);
    return scan;
}
function readFbxMeshNodes(file) {
    let fbx = null;
    const data = fs.readFileSync(file);
    try { fbx = parseFbxBinary(data); } catch { /* the file is damaged */ }
    const objects = fbx?.roots.find(r => r.name === 'Objects');
    if (!objects) return { meshes: [], isSkinned: SKIN_IN_TEXT_FBX_RE.test(data.toString('latin1')), hasAllMeshes: false };
    const conns = fbx.roots.find(r => r.name === 'Connections');
    const gs = fbx.roots.find(r => r.name === 'GlobalSettings');

    let unitScaleFactor = 1;
    if (gs) {
        const p70 = gs.children.find(c => c.name === 'Properties70');
        if (p70) for (const p of p70.children)
            if (p.props[0] === 'UnitScaleFactor' && typeof p.props[4] === 'number') unitScaleFactor = p.props[4];
    }
    const cm = unitScaleFactor / 100 || kFbxCmToMeters; // cm base -> metres

    const models = new Map(); // id -> { id, name, transform, parent, mesh }
    const geometryNames = new Map(); // a geometry without a name takes that of the first object that is connected to it, as in the engine
    const skins = new Set(), skinnedGeometries = new Set();
    for (const o of objects.children) {
        const id = String(o.props[0]);
        if (o.name === 'Geometry') {
            geometryNames.set(id, String(o.props[1] || '').split('\x00')[0]);
            continue;
        }
        if (o.name === 'Deformer' && o.props.includes('Skin')) skins.add(id);
        if (o.name !== 'Model') continue;
        const p70 = o.children.find(c => c.name === 'Properties70');
        models.set(id, {
            id,
            name: String(o.props[1] || '').split('\x00')[0],
            transform: readFbxTransform(p70),
            parent: null,
            mesh: false,
        });
    }
    if (conns) for (const c of conns.children) {
        if (c.name !== 'C' || c.props.length < 3 || c.props[0] !== 'OO') continue;
        const child = String(c.props[1]), parent = String(c.props[2]);
        if (models.has(child) && models.has(parent)) models.get(child).parent = parent;
        if (geometryNames.has(child) && models.has(parent)) {
            if (!geometryNames.get(child)) geometryNames.set(child, models.get(parent).name);
            Object.assign(models.get(parent), { mesh: true, meshName: geometryNames.get(child), geometry: child });
        }
        if (skins.has(child)) skinnedGeometries.add(parent);
    }
    // Only a damaged file has a circle of parents.
    for (const m of models.values())
        for (let p = m, above = new Set(); p; p = models.get(p.parent)) {
            above.add(p);
            if (above.has(models.get(p.parent))) p.parent = null;
        }
    const out = [];
    for (const m of models.values()) {
        if (!m.mesh) continue;
        out.push({ id: m.id, name: m.name, meshName: m.meshName, geometry: m.geometry, isSkinned: skinnedGeometries.has(m.geometry) });
    }
    // The frame of the engine is in meters and has X mirrored. An object stands at its pivot, so its parent does too.
    const placeOf = ({ transform: { pos, rot, scale }, parent }) => {
        const from = models.get(parent)?.transform.pivot ?? [0, 0, 0];
        return { pos: [-(pos[0] - from[0]) * cm, (pos[1] - from[1]) * cm, (pos[2] - from[2]) * cm], rot: [rot[0], -rot[1], -rot[2], rot[3]], scale };
    };
    return {
        meshes: out,
        objects: [...models.values()].map(m => ({ id: m.id, name: m.name, parent: m.parent, mesh: m.mesh, place: placeOf(m) })),
        isSkinned: skins.size > 0,
        hasAllMeshes: fbx.version >= 7000, // an older file has its meshes in the nodes of the objects, and they are not read
    };
}

// The meshes of a model that are a later level of another one: id -> id of the mesh with the first level. The import of the engine puts
// the levels of a mesh into one mesh.
function laterLevelsOf(meshes) {
    const levels = meshes.map(({ id, name }) => {
        const [, base = name, level = -1] = /^(.+)_LOD(\d+)$/i.exec(name) ?? [];
        return { id, base: base.toLowerCase(), level: Number(level) };
    });
    const first = new Map();
    for (const mesh of levels) if (!(first.get(mesh.base)?.level <= mesh.level)) first.set(mesh.base, mesh);
    return new Map(levels.filter(({ base, level }) => level > first.get(base).level).map(({ id, base }) => [id, first.get(base).id]));
}

// Build the node structure of a Unity YAML file (scene or prefab).
// Returns { nodes: Map<id,node>, anchorToNode: Map<anchor,id>, rootIds }.
function buildFileStructure(ctx, unityGuid, stack) {
    unityGuid = unityGuid.toLowerCase();
    if (ctx.structureCache.has(unityGuid)) return ctx.structureCache.get(unityGuid);

    const pkgEntry = ctx.pkg.get(unityGuid);
    if (!pkgEntry) return null;
    const assetPath = pkgEntry.assetPath;
    const ext = path.extname(assetPath).toLowerCase();

    if (ext === '.fbx') {
        const stem = path.basename(assetPath, path.extname(assetPath));
        const root = makeNode(stem);
        root.modelPart = 'root';
        const st = {
            isFbx: true,
            sourceGuid: unityGuid, documents: new Map(), lodGroups: [], anchorToLodGroup: new Map(), unsupportedStructuralOperations: [],
            nodes: new Map([[root.id, root]]),
            anchorToNode: new Map(), anchorTypes: new Map(),
            // id -> { name, type, levelOf }: levelOf is the node of the mesh that a later level belongs to
            objectsWithoutNode: new Map(),
            hasPartIds: false, hasAllIds: false, // set when the ids below the root are known, and when none is missing
            rootIds: [root.id], removedIds: new Set(),
        };
        const scan = scanFbxMeshNodes(pkgEntry), { meshes } = scan, objects = scan.objects ?? [];
        st.isSkinnedModel = scan.isSkinned;
        // Each object of the file has a node. A single object at the top is the root itself.
        const top = rootObject(objects, readModelIds(pkgEntry).keepsTop);
        const nodeOf = new Map(objects.map(object => [object.id, object === top ? root : makeNode(object.name)]));
        for (const object of objects) {
            const node = nodeOf.get(object.id);
            Object.assign(node, structuredClone(object.place));
            if (node === root) continue;
            node.modelPart = 'part';
            // The file does not say which of the objects without a mesh are bones.
            node.isBone = scan.isSkinned && !object.mesh;
            const parent = nodeOf.get(object.parent) ?? root;
            node.father = parent.id;
            node.order = st.nodes.size;
            parent.children.push(node.id);
            st.nodes.set(node.id, node);
        }
        const levelOf = laterLevelsOf(meshes);
        let shown = meshes.filter(mesh => !levelOf.has(mesh.id) && !FBX_COLLIDER_RE.test(mesh.name));
        if (!shown.length) shown = meshes.filter(mesh => mesh.name === stem).concat(meshes).slice(0, 1);
        const geometryOf = new Map(); // name of a mesh -> the first geometry with it, which the engine takes for the name
        for (const { meshName, geometry } of meshes) if (!geometryOf.has(meshName)) geometryOf.set(meshName, geometry);
        for (const mesh of shown) {
            const node = nodeOf.get(mesh.id);
            node.meshRef = { guid: unityGuid, fileID: null };
            node.meshName = mesh.meshName;
            if (mesh.isSkinned) markSkinned(node);
            else if (geometryOf.get(mesh.meshName) !== mesh.geometry) {
                node.meshRef = null;
                node.problems.push({ kind: 'mesh.leftOut', reason: 'another mesh of the model has the same name, and only the first one is converted' });
            }
            if (node !== root && node.meshRef && !node.skinned) stats.fbxSubPartNodes++;
        }
        if (!meshes.length) {
            if (scan.isSkinned) markSkinned(root);
            else if (scan.hasAllMeshes) root.problems.push({ kind: 'mesh.leftOut', reason: 'the model file has no mesh' });
            else Object.assign(root, { meshRef: { guid: unityGuid, fileID: null }, meshName: stem });
        }
        st.soleMeshId = shown.length > 1 ? null : nodeOf.get(shown[0]?.id)?.id ?? root.id;
        const shownIds = new Set(shown.map(mesh => mesh.id));
        indexModelIds(st, pkgEntry, scan.objects, object => ({ nodeId: nodeOf.get(object.id).id, isShown: shownIds.has(object.id), levelOf: nodeOf.get(levelOf.get(object.id))?.id ?? null }));
        ctx.structureCache.set(unityGuid, st);
        return st;
    }
    if (ext !== '.prefab' && ext !== '.unity') return null;

    const text = readAsset(pkgEntry, 'utf8');
    const anchors = new Set();
    const docs = parseUnityYaml(text, WANTED).filter(d => {
        if (anchors.has(d.anchor)) noteLeftOut('prefab.reference', assetPath, `Duplicate Unity document identity ${d.anchor}`);
        return !anchors.has(d.anchor) && anchors.add(d.anchor);
    });

    // RenderSettings (fog + ambient + skybox) lives only in the top-level .unity
    // scene; capture it once for the environment pass in emitScene.
    if (ext === '.unity' && !ctx.renderSettings) {
        const rs = docs.find(d => d.classId === '104' && d.data);
        if (rs) ctx.renderSettings = parseRenderSettings(rs.data);
    }

    // URP global Volume -> post-processing overrides. The demo scenes hang
    // their grade (Bloom / ColorAdjustments / ...) off a global Volume's
    // sharedProfile asset; resolve the winning global volume (highest
    // priority) and parse its profile once for the environment pass.
    if (ext === '.unity' && !ctx.volumeOverrides) {
        let best = null;
        for (const d of docs) {
            if (d.classId !== '114' || !d.data) continue;
            const scr = d.data.m_Script;
            if (!scr || String(scr.guid).toLowerCase() !== kUrpVolumeScriptGuid) continue;
            if (!truthy01(d.data.m_Enabled) || !truthy01(d.data.m_IsGlobal)) continue;
            const prio = asNum(d.data.priority, 0);
            const prof = d.data.sharedProfile && d.data.sharedProfile.guid
                ? String(d.data.sharedProfile.guid).toLowerCase() : null;
            if (!prof) continue;
            if (!best || prio >= best.prio) best = { prio, prof, owner: d.data.m_GameObject?.fileID };
        }
        if (best) {
            const entry = ctx.pkg.get(best.prof);
            const owner = docs.find(d => d.classId === '1' && d.anchor === best.owner)?.data?.m_Name;
            ctx.volumeOverrides = convertOrLeaveOut(ctx, best.prof, 'volume.leftOut', entry?.assetPath ?? String(owner ?? assetPath), () => {
                if (!entry) throw new Error(`the package does not have the volume profile ${best.prof}`);
                const text = readAsset(entry, 'utf8');
                if (!/^--- !u!114 /m.test(text)) throw new Error('the file holds no volume profile');
                return parseVolumeProfile(text);
            });
            if (ctx.verbose && ctx.volumeOverrides) {
                logInfo(`volume profile: ${path.basename(entry.assetPath)} -> `
                    + Object.keys(ctx.volumeOverrides).join(', '));
            }
        }
    }

    const st = {
        isFbx: false,
        nodes: new Map(),
        sourceGuid: unityGuid, documents: lodSource.indexDocuments(docs), lodGroups: [], anchorToLodGroup: new Map(), unsupportedStructuralOperations: [],
        anchorToNode: new Map(), // transform/GO/renderer anchor -> node id
        anchorTypes: new Map(),
        rootIds: [], removedIds: new Set(),
    };

    const goToNode = new Map(); // GO anchor -> node id
    let order = 0;

    // Pass 1: real transforms -> nodes.
    for (const d of docs) {
        if (d.classId !== '4' || d.stripped || !d.data) continue;
        const node = makeNode('');
        node.order = order++;
        readTRS(node, d.data);
        node.fatherAnchor = (d.data.m_Father && d.data.m_Father.fileID) || '0';
        st.nodes.set(node.id, node);
        st.anchorToNode.set(d.anchor, node.id);
        const go = d.data.m_GameObject && d.data.m_GameObject.fileID;
        if (go && go !== '0') { st.anchorToNode.set(go, node.id); goToNode.set(go, node.id); }
    }

    // Pass 2: real GameObjects -> name/active.
    for (const d of docs) {
        if (d.classId !== '1' || d.stripped || !d.data) continue;
        const nid = goToNode.get(d.anchor);
        if (!nid) continue;
        const node = st.nodes.get(nid);
        node.name = String(d.data.m_Name ?? '');
        node.active = truthy01(d.data.m_IsActive);
    }

    // Pass 2.5: index stripped docs per instance. A stripped doc's anchor is
    // the object's computed fileID in THIS file; its m_CorrespondingSourceObject
    // fileID is the object's id in the source prefab's namespace — the same
    // namespace m_Modifications targets use. For a single-root variant prefab
    // the one unresolvable class-4 corr id IS the instance root transform's
    // computed id, which lets mod application discriminate root vs deep targets.
    const strippedByInstance = new Map(); // instAnchor -> { t4: [corr], t1: [corr] }
    for (const d of docs) {
        if (!d.stripped || (d.classId !== '4' && d.classId !== '1') || !d.data) continue;
        const inst = d.data.m_PrefabInstance && d.data.m_PrefabInstance.fileID;
        const corr = d.data.m_CorrespondingSourceObject && d.data.m_CorrespondingSourceObject.fileID;
        if (!inst || !corr) continue;
        if (!strippedByInstance.has(inst)) strippedByInstance.set(inst, { t4: [], t1: [] });
        strippedByInstance.get(inst)[d.classId === '4' ? 't4' : 't1'].push(corr);
    }

    // Pass 3: nested prefab instances.
    for (const d of docs) {
        if (d.classId !== '1001' || !d.data) continue;
        const nodeCount = st.nodes.size, groupCount = st.lodGroups.length;
        try {
            expandPrefabInstance(ctx, st, d, [...stack, unityGuid], strippedByInstance.get(d.anchor));
        } catch (err) {
            noteLeftOut('prefab.leftOut', `${assetPath}: ${instanceName(ctx, d)}`, reasonOf(err), `${assetPath}/${d.anchor}`);
            for (const id of [...st.nodes.keys()].slice(nodeCount)) st.nodes.delete(id);
            st.lodGroups.length = groupCount;
        }
    }

    // Pass 4: stripped objects/components alias into expanded instance clones.
    for (const d of docs) {
        if (!d.stripped || !(['4', '1', '23', '33', '108', '114', '205'].includes(d.classId) || isSkipped(d.classId))) continue;
        if (!d.data) continue;
        const instAnchor = d.data.m_PrefabInstance && d.data.m_PrefabInstance.fileID;
        const corr = d.data.m_CorrespondingSourceObject && d.data.m_CorrespondingSourceObject.fileID;
        const inst = st.instanceClones && st.instanceClones.get(instAnchor);
        if (!inst) continue;
        if (String(d.data.m_CorrespondingSourceObject?.guid || '').toLowerCase() !== inst.sourceGuid) {
            noteLeftOut('prefab.reference', assetPath, `Stripped object ${d.anchor} names a foreign source prefab`);
            continue;
        }
        if (d.classId === '205') {
            const group = inst.groupClones.get(inst.sub.anchorToLodGroup.get(corr));
            if (group) st.anchorToLodGroup.set(d.anchor, group);
            else noteLeftOut('lodGroup.leftOut', assetPath, `Unresolved stripped LODGroup ${d.anchor}`);
            continue;
        }
        const { nodeId: subNodeId, object } = targetOf(inst.sub, corr);
        const component = d.classId !== '4' && d.classId !== '1';
        let cloneId = subNodeId ? inst.map.get(subNodeId) : null;
        // An object that no file lists. The bones of a skinned model can be such objects.
        if (!cloneId && !component)
            cloneId = !object && inst.sub.isSkinnedModel && inst.sub.isRootListed ? boneNode(st, inst) : inst.rootCloneId;
        if (!cloneId && inst.sub.isFbx && inst.sub.soleMeshId) cloneId = RENDERER_CLASSES[d.classId] ? inst.map.get(inst.sub.soleMeshId) : inst.rootCloneId;
        if (cloneId) st.anchorToNode.set(d.anchor, cloneId);
    }

    // Pass 5: real mesh filters / renderers (can attach to real or stripped GOs).
    for (const d of docs) {
        if (!d.data || d.stripped) continue;
        const go = d.data.m_GameObject && d.data.m_GameObject.fileID;
        const nid = go && st.anchorToNode.get(go);
        if (d.classId === '33') {
            if (!nid) continue;
            const node = st.nodes.get(nid);
            if (!node) continue;
            bindMesh(node, d.data.m_Mesh, st);
            st.anchorToNode.set(d.anchor, nid);
        } else if (d.classId === '23') {
            if (!nid) continue;
            const node = st.nodes.get(nid);
            if (!node) continue;
            node.rendererEnabled = truthy01(d.data.m_Enabled);
            node.castMode = asNum(d.data.m_CastShadows, 0);
            node.receiveShadows = truthy01(d.data.m_ReceiveShadows);
            // A real (non-instanced) MeshRenderer serializes its material slots
            // inline. The FBX loader splits a multi-material mesh into one submesh
            // per material (<base>_0.._N-1), so the slot count is the part count.
            if (Array.isArray(d.data.m_Materials) && d.data.m_Materials.length > 0) {
                node.materialRefs = d.data.m_Materials.map((m, slot) => materialReference(node, m, slot, st));
                if (node.materialRefs.length > 1)
                    node.matCount = node.materialRefs.length;
            }
            st.anchorToNode.set(d.anchor, nid);
        } else if (d.classId === '108') {
            const type = lightType(d.data.m_Type);
            const node = nid && st.nodes.get(nid);
            // A light of another type keeps its values: an instance can change the type.
            if (node) {
                const col = d.data.m_Color || {};
                const shadowType = d.data.m_Shadows && d.data.m_Shadows.m_Type;
                node.light = {
                    type,
                    color: [asNum(col.r, 1), asNum(col.g, 1), asNum(col.b, 1)],
                    intensity: asNum(d.data.m_Intensity, 1),
                    range: asNum(d.data.m_Range, 10),
                    shadows: truthy01(shadowType),
                    enabled: truthy01(d.data.m_Enabled),
                };
                st.anchorToNode.set(d.anchor, nid);
            }
        } else if (d.classId === '114') {
            // UniversalAdditionalLightData (identified by its tier field): the
            // per-light URP additional-shadow resolution tier, an index into
            // the RP asset's tier resolutions (0/1/2 = low/medium/high).
            const tier = d.data.m_AdditionalLightsShadowResolutionTier;
            if (tier !== undefined && nid) {
                const node = st.nodes.get(nid);
                if (node) node.urpShadowTier = asNum(tier, null);
                st.anchorToNode.set(d.anchor, nid);
            }
            // The scripts of the render pipeline are not files of the package.
            const script = ctx.pkg.get(String(d.data.m_Script?.guid || '').toLowerCase());
            if (script && truthy01(d.data.m_Enabled))
                st.nodes.get(nid)?.problems.push({ kind: 'script.leftOut', reason: `the script ${path.basename(script.assetPath)} is not converted` });
        }
        else if (d.classId === '205') stats.lodGroups++;
        else if (isSkipped(d.classId)) {
            const node = st.nodes.get(nid);
            if (node) {
                // A particle system has no switch of its own.
                const isOn = truthy01(d.data.m_Enabled ?? 1);
                if (d.classId === '137') markSkinned(node, isOn);
                else node.skippedComponents[d.classId] = isOn;
                st.anchorToNode.set(d.anchor, nid);
            }
        }
    }

    for (const d of docs)
        if (st.anchorToNode.has(d.anchor)) st.anchorTypes.set(d.anchor, d.classId);
    indexNestedComponentAliases(st, docs, reason => noteLeftOut('prefab.reference', assetPath, reason));
    lodSource.readGroups(st, docs, (owner, err) => {
        const reason = reasonOf(err);
        if (owner) owner.problems.push({ kind: 'lodGroup.leftOut', reason });
        else noteLeftOut('lodGroup.leftOut', assetPath, reason);
    });

    // Pass 6: resolve father links.
    for (const node of st.nodes.values()) {
        if (node.father !== null) continue; // instance-internal links already set
        const fa = node.fatherAnchor;
        if (!fa || fa === '0') { node.father = 'ROOT'; continue; }
        const pid = st.anchorToNode.get(fa);
        if (pid && pid !== node.id) node.father = pid;
        else { node.father = 'ROOT'; stats.unresolvedFatherLinks++; }
    }
    breakFatherLoops(st, assetPath);
    for (const node of st.nodes.values()) {
        if (node.father === 'ROOT') { node.father = null; st.rootIds.push(node.id); }
        else st.nodes.get(node.father).children.push(node.id);
    }
    st.rootIds.sort((a, b) => st.nodes.get(a).order - st.nodes.get(b).order);
    for (const node of st.nodes.values()) {
        node.children.sort((a, b) => st.nodes.get(a).order - st.nodes.get(b).order);
        node.meshName ??= node.name;
    }

    ctx.structureCache.set(unityGuid, st);
    return st;
}

// The node of a bone that no file lists, for the objects that the file attaches to it.
function boneNode(st, inst) {
    if (!inst.boneId) {
        const node = makeNode('Bone');
        node.isBone = true;
        node.father = inst.rootCloneId;
        node.order = st.nodes.size;
        st.nodes.set(node.id, node);
        inst.boneId = node.id;
    }
    return inst.boneId;
}

// Objects that are above each other in a circle hang below no root. The first one that is found becomes a root.
function breakFatherLoops(st, assetPath) {
    const walkOf = new Map(); // node -> the node whose walk to the root came through it first
    for (const node of st.nodes.values()) {
        let cur = node;
        while (cur && !walkOf.has(cur)) { walkOf.set(cur, node); cur = st.nodes.get(cur.father); }
        if (!cur || walkOf.get(cur) !== node) continue;
        cur.father = 'ROOT';
        noteLeftOut('prefab.reference', assetPath, `The object ${cur.name || 'Unnamed'} is above itself, so it has no parent now`);
    }
}

const TRS_PROPS = new Set([
    'm_LocalPosition.x', 'm_LocalPosition.y', 'm_LocalPosition.z',
    'm_LocalRotation.x', 'm_LocalRotation.y', 'm_LocalRotation.z', 'm_LocalRotation.w',
    'm_LocalScale.x', 'm_LocalScale.y', 'm_LocalScale.z',
]);
// The other changes that applyModification takes.
const RENDERER_PROPS = new Set(['m_Enabled', 'm_CastShadows', 'm_ReceiveShadows']);
const OBJECT_PROPS = new Set(['m_Name', 'm_IsActive', ...RENDERER_PROPS]);

const RENDERER_CLASSES = { 23: 'MeshRenderer', 33: 'MeshFilter', 137: 'SkinnedMeshRenderer' };
// Components that have no node here.
const OTHER_MODEL_CLASSES = { 20: 'Camera', 64: 'MeshCollider', 95: 'Animator', 108: 'Light', 111: 'Animation', 205: 'LODGroup' };
const MODEL_CLASSES = { 1: 'GameObject', 4: 'Transform', ...RENDERER_CLASSES, ...OTHER_MODEL_CLASSES };
// The id of an object of a model of the newer kind (fileIdsGeneration 2), or of a component of it. `objectPath` has a
// slash before each name, and is empty for the root.
const modelObjectId = (type, objectPath) =>
    xxHash64(`Type:${MODEL_CLASSES[type]}->//RootNode/root${objectPath}${type === '1' ? '' : `/${MODEL_CLASSES[type]}`}0`);

// `100002: Lid`, or since 2019 `1: 100002` with `second: Lid` in the next line.
const MODEL_ID_RE = /^ +(\d+): (?:(-?\d+)\r?\n +second: )?(.*)$/gm;

// The ids that an older model lists in its import settings: [{ id, type, name }]. The class is in an id of that kind.
// `hasNewerIds` is set for a model of the newer kind, whose ids are hashes, and `keepsTop` for one that keeps a single
// object at the top below the root.
function readModelIds(entry) {
    const settingsFile = path.join(entry.dir, 'asset.meta');
    const settings = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : '';
    const ids = Array.from(settings.matchAll(MODEL_ID_RE), ([, first, second, name]) =>
        ({ id: second ?? first, type: second ? first : first.slice(0, -5), name: name.trim() }));
    return { ids, hasNewerIds: /^ +fileIdsGeneration: 2\r?$/m.test(settings), keepsTop: /^ +preserveHierarchy: 1\r?$/m.test(settings) };
}

// The path of each object of a model below the root: a single object at the top is the root itself, unless the import
// settings keep it. An object whose path another one has too is not in the result: its id is not known.
const rootObject = (objects, keepsTop) => {
    const tops = objects.filter(object => !object.parent);
    return tops.length === 1 && !keepsTop ? tops[0] : null;
};
function modelObjectPaths(objects, keepsTop) {
    const byId = new Map(objects.map(object => [object.id, object])), top = rootObject(objects, keepsTop);
    const paths = new Map(top ? [[top.id, '']] : []);
    const pathOf = object => {
        if (!paths.has(object.id)) paths.set(object.id, `${object.parent ? pathOf(byId.get(object.parent)) : ''}/${object.name}`);
        return paths.get(object.id);
    };
    const count = new Map();
    for (const object of objects) count.set(pathOf(object), (count.get(pathOf(object)) ?? 0) + 1);
    return new Map([...paths].filter(([, objectPath]) => count.get(objectPath) === 1));
}

// The nodes of the ids that a model gives to its objects, and the names of the components that have no node. An older model
// lists its ids. A newer one does not, and its ids come from `objects`; without them only the ids at the root are known.
// `partOf(object)` is { nodeId, isShown, levelOf }: isShown is set for a mesh that is not a later level or a collider.
function indexModelIds(st, entry, objects, partOf) {
    const { ids, hasNewerIds, keepsTop } = readModelIds(entry), [rootId] = st.rootIds;
    const index = (id, type, nodeId) => { st.anchorToNode.set(id, nodeId); st.anchorTypes.set(id, type); };
    const indexObject = (id, type, name, object) => {
        const part = object && partOf(object);
        if (part && (type === '1' || type === '4' || (RENDERER_CLASSES[type] && part.isShown))) return index(id, type, part.nodeId);
        st.objectsWithoutNode.set(id, { name, type, levelOf: RENDERER_CLASSES[type] && part ? part.levelOf : null });
    };
    const paths = hasNewerIds && objects ? modelObjectPaths(objects, keepsTop) : null;
    st.hasPartIds = !!paths;
    st.hasAllIds = st.hasPartIds && paths.size === objects.length;
    st.isRootListed = hasNewerIds;
    for (const type of ['1', '4']) index(modelObjectId(type, ''), type, rootId);
    if (!paths) index(modelObjectId('23', ''), '23', st.soleMeshId ?? rootId);
    for (const { id, type, name } of ids) {
        if (name === '//RootNode') {
            st.isRootListed = true;
            if (RENDERER_CLASSES[type] || ['1', '4'].includes(type)) index(id, type, rootId);
            continue;
        }
        const [object, other] = (objects ?? []).filter(o => o.name === name && (o.mesh || !RENDERER_CLASSES[type]));
        if (MODEL_CLASSES[type]) indexObject(id, type, name, other ? null : object);
    }
    if (!paths) return;
    // The file does not say which other components an object has, so each one can have all of them.
    const others = Object.keys(OTHER_MODEL_CLASSES);
    for (const type of others) indexObject(modelObjectId(type, ''), type, st.nodes.get(rootId).name);
    for (const object of objects) {
        if (!paths.has(object.id)) continue;
        const types = [...(paths.get(object.id) ? ['1', '4', ...others] : []), ...(object.mesh ? Object.keys(RENDERER_CLASSES) : [])];
        for (const type of types) indexObject(modelObjectId(type, paths.get(object.id)), type, object.name, object);
    }
}

const isFileId = id => /^-?\d+$/.test(id);
// The id of an object of a nested prefab in the file that nests it, and back: the operation is its own inverse.
const nestedId = (sourceId, instanceId) =>
    ((BigInt(sourceId) ^ BigInt(instanceId)) & ((1n << 63n) - 1n)).toString();

// nestedId drops the sign of a source id, so a nested id names one of two.
const signedIds = fileID => [fileID, (BigInt(fileID) - (1n << 63n)).toString()];

// The document of a target, in the file itself or in a prefab nested in it; null when no file lists it.
function findDocument(st, fileID) {
    if (!isFileId(fileID)) return null;
    const [id, negative] = signedIds(fileID);
    const own = st.documents.get(id) ?? st.documents.get(negative);
    if (own) return own;
    for (const [instanceId, inst] of st.instanceClones || []) {
        const nested = findDocument(inst.sub, nestedId(fileID, instanceId));
        if (nested) return nested;
    }
    return null;
}

// The node and the class of a target, in the file itself or in a prefab nested in it. `removed` is set when an instance
// in between took the target out: a change of it has no effect. `object` is an object of a model without a node, as in
// objectsWithoutNode. Empty when no file lists the target.
function targetOf(st, fileID) {
    if (!isFileId(fileID)) return {};
    for (const id of signedIds(fileID)) {
        if (st.removedIds.has(id)) return { removed: true };
        if (st.anchorToNode.has(id)) return { nodeId: st.anchorToNode.get(id), type: st.anchorTypes.get(id) };
        if (st.objectsWithoutNode?.has(id)) return { object: st.objectsWithoutNode.get(id) };
    }
    for (const [instanceId, inst] of st.instanceClones || []) {
        if (inst.hasOtherIds) continue;
        const nested = targetOf(inst.sub, nestedId(fileID, instanceId));
        if (nested.removed) return nested;
        if (nested.nodeId) return { nodeId: inst.map.get(nested.nodeId), type: nested.type };
        if (nested.object) return { object: { ...nested.object, levelOf: inst.map.get(nested.object.levelOf) } };
    }
    return {};
}

// True when the id of each object of a file is known. A target that is not one of them is most likely an object that the
// file had in an earlier version; the source keeps such a change and does nothing with it.
function hasAllIds(st) {
    st.hasAllIds ??= [...st.documents.values()].filter(doc => doc.classId === '1001').every(doc => {
        const inst = st.instanceClones?.get(doc.anchor); // none for a prefab that is left out
        return inst && !inst.hasOtherIds && hasAllIds(inst.sub);
    });
    return st.hasAllIds;
}

const noObjectFor = (props, object) => `The converter has no object for the changed ${props}${object ? ` of ${object.name}` : ''}`;

// True when a file lists the root: a target that no file lists is then another object. Only a model without import
// settings does not list it.
function isRootListed(st) {
    for (const inst of st.instanceClones?.values() ?? [])
        if (inst.rootCloneId === st.rootIds[0]) return isRootListed(inst.sub);
    return !st.isFbx || st.isRootListed;
}

// True for a component that has no node, such as a script. A target that no file lists is not one: the
// caller may take it for the root.
function isComponentWithoutNode(st, fileID) {
    if (OTHER_MODEL_CLASSES[targetOf(st, fileID).object?.type]) return true;
    const doc = findDocument(st, fileID);
    // A RectTransform at the root of a prefab places the instance.
    if (doc?.classId === '224') return (doc.data?.m_Father?.fileID ?? '0') !== '0';
    return !!doc && !['1', '4', '23', '33', '137'].includes(doc.classId);
}

// Some prefab files serialize only their nested transform aliases; outer
// variants still address the unlisted renderer/MeshFilter aliases. Admit the
// legacy XOR namespace only when THIS instance's serialized aliases confirm
// it. Other Unity ID schemes retain explicit aliases and leave an unresolved mesh
// override out, rather than guessing that an unknown component is the root.
// `leaveOut(reason)` takes an alias that names two objects: the first one keeps it.
function indexNestedComponentAliases(st, docs, leaveOut) {
    const isAmbiguous = (alias, type, sourceId, instanceId, sourceGuid) => {
        const direct = st.documents.get(alias);
        if (direct && (!direct.stripped || direct.classId !== type ||
            direct.data?.m_PrefabInstance?.fileID !== instanceId ||
            direct.data?.m_CorrespondingSourceObject?.fileID !== sourceId ||
            String(direct.data?.m_CorrespondingSourceObject?.guid || '').toLowerCase() !== sourceGuid))
            return true;
        return type === '205' ? st.anchorToNode.has(alias) || st.anchorTypes.has(alias) : st.anchorToLodGroup.has(alias);
    };
    const refsByInstance = new Map();
    for (const d of docs) {
        if (!d.stripped || !['1', '4', '23', '33', '205'].includes(d.classId) || !d.data?.m_CorrespondingSourceObject?.fileID) continue;
        const instanceId = d.data.m_PrefabInstance?.fileID;
        if (!refsByInstance.has(instanceId)) refsByInstance.set(instanceId, []);
        refsByInstance.get(instanceId).push(d);
    }
    for (const [instanceId, inst] of st.instanceClones || []) {
        const refs = refsByInstance.get(instanceId);
        inst.hasOtherIds = !!refs?.some(d => String(d.data.m_CorrespondingSourceObject.guid || '').toLowerCase() !== inst.sourceGuid
            || !isFileId(d.data.m_CorrespondingSourceObject.fileID) || nestedId(d.data.m_CorrespondingSourceObject.fileID, instanceId) !== d.anchor);
        if (!refs || inst.hasOtherIds) continue;
        for (const [anchor, type] of inst.sub.anchorTypes) {
            if (!['23', '33', '108', '114'].includes(type) && !isSkipped(type)) continue;
            const alias = nestedId(anchor, instanceId), clone = inst.map.get(inst.sub.anchorToNode.get(anchor));
            if (!clone) continue;
            if (isAmbiguous(alias, type, anchor, instanceId, inst.sourceGuid) || (st.anchorToNode.get(alias) ?? clone) !== clone) {
                leaveOut(`Ambiguous nested component identity ${alias} in instance ${instanceId}`);
                continue;
            }
            st.anchorToNode.set(alias, clone);
            st.anchorTypes.set(alias, type);
        }
        for (const [anchor, group] of inst.sub.anchorToLodGroup) {
            const alias = nestedId(anchor, instanceId), clone = inst.groupClones.get(group);
            if (isAmbiguous(alias, '205', anchor, instanceId, inst.sourceGuid) || (st.anchorToLodGroup.get(alias) ?? clone) !== clone) {
                leaveOut(`Ambiguous nested component identity ${alias} in instance ${instanceId}`);
                continue;
            }
            st.anchorToLodGroup.set(alias, clone);
        }
    }
}

// The node of the mesh in a file that is one model with one mesh, and nothing else: a mesh override with a target that no file lists is
// for it. Null for another file.
function soleMeshOf(st) {
    if (st.isFbx) return st.soleMeshId;
    const [inst] = st.instanceClones?.values() ?? [];
    return inst && st.nodes.size === inst.map.size ? inst.map.get(soleMeshOf(inst.sub)) ?? null : null;
}

const listOf = value => (Array.isArray(value) ? value : []);

// The name of an instance: its own, or that of its prefab.
function instanceName(ctx, doc) {
    const guid = String(doc.data.m_SourcePrefab?.guid || '').toLowerCase();
    const rename = listOf(doc.data.m_Modification?.m_Modifications).find(m => m?.propertyPath === 'm_Name' && m.value);
    return String(rename?.value ?? (ctx.pkg.has(guid) ? fbxStem(ctx, guid) : `prefab ${guid}`));
}

// Takes the objects and components that the instance removes out of its clone.
function applyRemovals(st, sub, map, groupClones, mod, instanceId, leaveOverrideOut, isOutdated) {
    const idsOf = value => listOf(value).map(ref => ref?.fileID ?? '0').filter(id => id !== '0');
    const objects = idsOf(mod.m_RemovedGameObjects);
    for (const id of [...objects, ...idsOf(mod.m_RemovedComponents)]) {
        const { nodeId, type, removed, object } = targetOf(sub, id);
        if (isFileId(id)) st.removedIds.add(nestedId(id, instanceId));
        const group = groupClones.get(sub.anchorToLodGroup.get(id));
        if (group) group.enabled = false;
        const node = st.nodes.get(map.get(nodeId));
        if (!node && !removed && objects.includes(id) && !isOutdated(id, object)) leaveOverrideOut(`Unresolved removed object ${object?.name ?? id}, so it is still there`);
        if (!node) continue;
        if (type === '1') node.active = false;
        else if (type === '23' || type === '33') removeMesh(node);
        else if (type === '108') node.light = null;
        else delete node.skippedComponents[type];
    }
}

// Expand one PrefabInstance doc into `st` by cloning the source structure
// and applying m_Modifications. A target that no file lists is an object of a
// model: a single-node prop takes it at its root, and the report names the rest.
function expandPrefabInstance(ctx, st, doc, stack, strippedRefs) {
    const mod = doc.data.m_Modification || {}, modifications = listOf(mod.m_Modifications);
    const srcGuid = doc.data.m_SourcePrefab && String(doc.data.m_SourcePrefab.guid || '').toLowerCase();
    const { assetPath } = ctx.pkg.get(st.sourceGuid), where = `${assetPath}: ${instanceName(ctx, doc)}`, id = `${assetPath}/${doc.anchor}`;
    let sub = null;
    if (!srcGuid) noteLeftOut('prefab.leftOut', where, 'the instance names no prefab', id);
    else if (stack.includes(srcGuid)) noteLeftOut('prefab.leftOut', where, 'the prefab contains itself', id);
    else sub = convertOrLeaveOut(ctx, srcGuid, 'prefab.leftOut', where, () => {
        if (!ctx.pkg.has(srcGuid)) throw new Error(`the package does not have the prefab ${srcGuid}`);
        const built = buildFileStructure(ctx, srcGuid, stack);
        if (!built?.rootIds.length) throw new Error(`no object in ${ctx.pkg.get(srcGuid).assetPath} can be converted`);
        return built;
    }, id);
    if (!sub) { stats.unresolvedPrefabSources++; return; }
    lodSource.recordStructuralOperations(st, sub, doc);
    if (sub.rootIds.length !== 1) {
        warn(`prefab ${srcGuid} has ${sub.rootIds.length} roots; using first`, ctx.verbose);
    }

    stats.prefabInstancesExpanded++;

    // Clone the source node tree.
    const map = new Map(); // sub node id -> clone id
    for (const [sid, snode] of sub.nodes) {
        const c = cloneNode(snode);
        c.order = st.nodes.size; // keep file order grouping
        map.set(sid, c.id);
        st.nodes.set(c.id, c);
    }
    for (const [sid, snode] of sub.nodes) {
        const c = st.nodes.get(map.get(sid));
        c.father = snode.father ? map.get(snode.father) : null;
    }
    const groupState = lodSource.cloneGroups(st, sub, map, doc.anchor, modifications);
    const rootCloneId = map.get(sub.rootIds[0]);
    const rootClone = st.nodes.get(rootCloneId);
    // Instance root attaches into the CONTAINER file via m_TransformParent.
    rootClone.father = null;
    rootClone.fatherAnchor = (mod.m_TransformParent && mod.m_TransformParent.fileID) || '0';
    // Non-root clones keep resolved internal fathers; mark them done.
    for (const [sid, snode] of sub.nodes) {
        if (sid === sub.rootIds[0]) continue;
        const c = st.nodes.get(map.get(sid));
        if (c.father === null) c.father = rootCloneId; // orphan safety
    }

    // An override that names nothing here is passed over, and the report names the instance.
    const leaveOverrideOut = reason =>
        rootClone.problems.push({ kind: 'prefab.override', reason: `${reason} (${ctx.pkg.get(srcGuid).assetPath})` });
    groupState.problems.forEach(leaveOverrideOut);
    const outdatedIds = new Set();
    // Asked for a target without a node.
    const isOutdated = (id, object) => !object && isFileId(id) && hasAllIds(sub) && !findDocument(sub, id) && !!outdatedIds.add(id);

    // Object references are not scalar properties. A missing/null replacement
    // must clear the inherited mesh; an unsupported replacement must never
    // silently render the inherited FBX in its place.
    for (const m of modifications) {
        if (m?.propertyPath !== 'm_Mesh' || groupState.handled.has(m)) continue;
        const target = m.target;
        if (!target || String(target.guid || '').toLowerCase() !== srcGuid) {
            leaveOverrideOut(`Mesh override target ${target?.guid ?? 'no guid'}/${lodSource.idText(target)} is outside the prefab`);
            continue;
        }
        const { nodeId, type, removed, object } = targetOf(sub, target.fileID);
        // A mesh collider (64) is not converted, nor a skinned (137) or a particle renderer (199) of a prefab.
        if (removed || object?.type === '64' || ['64', '137', '199'].includes(findDocument(sub, target.fileID)?.classId)) continue;
        let node = nodeId && type === '33' ? st.nodes.get(map.get(nodeId)) : null;
        if (!node && !object && !hasAllIds(sub) && !findDocument(sub, target.fileID)) node = st.nodes.get(map.get(soleMeshOf(sub))) ?? null;
        if (!node && !nodeId && isOutdated(target.fileID, object)) continue;
        if (!node) {
            leaveOverrideOut(`Unresolved MeshFilter override ${lodSource.idText(target)}, so the mesh of the prefab stays`);
        } else if (!m.objectReference || m.objectReference.fileID === undefined) {
            removeMesh(node);
            node.problems.push({ kind: 'mesh.leftOut', reason: `Missing MeshFilter objectReference ${lodSource.idText(target)}` });
        } else {
            bindMesh(node, m.objectReference, st);
        }
    }

    // Material overrides: recover m_Materials.Array.{size,data[k]} mods and bind
    // each to the specific renderer it targets. Unity computes the target as
    // {fileID: <renderer id in the source prefab>, guid: <source prefab guid>,
    // type: 3}; the guid always equals this instance's m_SourcePrefab (verified
    // on two demo packs), so the renderer resolves through the
    // source structure's anchorToNode (renderer/GO/transform id -> source node)
    // and then the clone map. Per-renderer resolution places recolours on the
    // right sub-part of a multi-part prop — a jewellery-box lid, chandelier
    // glass, window glass, drawer front — that a single-mesh heuristic bound to
    // the body (or dropped entirely once >1 renderer was overridden).
    //
    // A renderer id the source doesn't index (one of a model that cannot be read) has
    // no node to resolve to.
    // A SINGLE-target instance then falls back to the sole mesh clone — the
    // dominant wrapper-prefab case, and how the previous pass bound everything.
    // A MULTI-target instance gets no fallback: smearing a partial recolour onto
    // the wrong sub-part is worse than leaving that slot at its FBX default, so
    // the unresolved slot is dropped and counted.
    const materialSeenTargets = new Set();
    const kMaxMaterialSlots = 4096; // far above a real mesh; a larger number is damage, and would fill the memory
    {
        const matByTarget = new Map(); // target fileID -> { size, slots: Map<idx, matGuid|null> }
        for (const m of modifications) {
            if (!m || !m.propertyPath || !m.target || groupState.handled.has(m)) continue;
            const t = m.target.fileID || '0';
            const sz = /^m_Materials\.Array\.size$/.exec(m.propertyPath);
            const dm = /^m_Materials\.Array\.data\[(\d+)\]$/.exec(m.propertyPath);
            if (!sz && !dm) continue;
            if (String(m.target.guid || '').toLowerCase() !== srcGuid) {
                leaveOverrideOut(`Material override target ${m.target.guid ?? 'no guid'}/${t} is outside the prefab`);
                continue;
            }
            if (!matByTarget.has(t)) matByTarget.set(t, { size: null, slots: new Map() });
            const rec = matByTarget.get(t);
            if (sz) {
                if (/^\d+$/.test(String(m.value)) && Number(m.value) <= kMaxMaterialSlots) rec.size = Number(m.value);
                else leaveOverrideOut(`Invalid material array size ${m.value ?? 'no value'}`);
            }
            else {
                const idx = parseInt(dm[1], 10);
                // Material assignment lives in objectReference, not value.
                if (idx >= kMaxMaterialSlots) leaveOverrideOut(`Invalid material array index ${dm[1]}`);
                else if (!m.objectReference || m.objectReference.fileID === undefined)
                    leaveOverrideOut(`Missing material objectReference ${t}`);
                else rec.slots.set(idx, materialReference(rootClone, m.objectReference, idx, st));
            }
        }
        if (matByTarget.size > 0) {
            const meshClones = [];
            for (const cid of map.values()) {
                const c = st.nodes.get(cid);
                if (c.meshRef?.guid || c.meshPrimitive) meshClones.push(c);
            }
            // Fallback target for unresolved renderer ids: the sole mesh node
            // (single-mesh wrapper / direct FBX), else the root body of a
            // multi-node prop.
            const soleMeshClone = meshClones.length === 1 ? meshClones[0]
                : (rootClone.meshRef?.guid ? rootClone : null);
            const singleTarget = matByTarget.size === 1;
            for (const [t, rec] of matByTarget) {
                materialSeenTargets.add(t);
                const { nodeId, type, removed, object } = targetOf(sub, t);
                if (removed || (isSkipped(type) && type !== '137') || (!nodeId && isComponentWithoutNode(sub, t))) continue;
                const near = object && st.nodes.get(map.get(object.levelOf));
                if (near) {
                    const materials = Object.fromEntries([...rec.slots].map(([idx, ref]) => [`${object.name}/${idx}`, ref?.guid]));
                    near.laterLevelMaterials = { ...near.laterLevelMaterials, ...materials };
                    continue;
                }
                let node = ['23', '137'].includes(type) ? st.nodes.get(map.get(nodeId)) : null;
                if (!node && !object && singleTarget && sub.isFbx && !sub.hasPartIds) node = soleMeshClone;
                if (!node && isOutdated(t, object)) continue;
                if (!node) {
                    stats.droppedMaterialOverrides += [...rec.slots.values()].filter(Boolean).length;
                    leaveOverrideOut(noObjectFor('m_Materials', object));
                    continue;
                }
                if (rec.size !== null) {
                    node.materialRefs = Array.from({ length: rec.size }, (_, i) => node.materialRefs[i] ?? null);
                    for (const idx of [...rec.slots.keys()].filter(i => i >= rec.size)) {
                        leaveOverrideOut(`Material slot ${idx} exceeds overridden array size ${rec.size}`);
                        rec.slots.delete(idx);
                    }
                }
                // Overlay only the overridden slots; slots the mod leaves alone
                // keep whatever the wrapper/FBX already supplied.
                for (const [idx, ref] of rec.slots) node.materialRefs[idx] = ref;
                node.matCount = Math.max(1, node.materialRefs.length);
                stats.materialOverridesBound += [...rec.slots.values()].filter(Boolean).length;
            }
        }
    }

    // Root discrimination: among this instance's stripped-doc corr ids, the
    // ones the source structure cannot resolve are computed ids of nested
    // objects. Exactly one unresolved class-4 corr => the root transform's
    // computed id (Synty variant prefabs: prefab wrapping an FBX).
    let rootTransformCorr = null, rootGoCorr = null;
    if (strippedRefs) {
        const isUnlisted = c => { const { nodeId, removed, object } = targetOf(sub, c); return !nodeId && !removed && !object; };
        const un4 = strippedRefs.t4.filter(isUnlisted);
        const un1 = strippedRefs.t1.filter(isUnlisted);
        if (un4.length === 1) rootTransformCorr = un4[0];
        if (un1.length === 1) rootGoCorr = un1[0];
    }

    // Apply modifications grouped by target fileID.
    const groups = new Map();
    for (const m of modifications) {
        if (!m || !m.target || m.propertyPath === 'm_Mesh' || groupState.handled.has(m)) continue;
        const t = m.target.fileID || '0';
        if (!groups.has(t)) groups.set(t, []);
        groups.get(t).push(m);
    }
    const soleMesh = st.nodes.get(map.get(soleMeshOf(sub)));
    const rootListed = isRootListed(sub) || [...groups.keys()].some(target => targetOf(sub, target).nodeId === sub.rootIds[0]);
    let rootTrsApplied = false, rootNameApplied = false;
    for (const [target, mods] of groups) {
        // Material-override group already handled by the recovery pass above
        // (bound to its renderer, or dropped as unresolvable) — don't route it
        // to the root or count it again as a dropped deep override.
        if (materialSeenTargets.has(target)
            && mods.every(m => m && /^m_Materials\.Array\./.test(m.propertyPath))) {
            continue;
        }
        if (!isFileId(target)) {
            leaveOverrideOut(`Invalid override target ${target}`);
            continue;
        }
        const { nodeId, type, removed, object } = targetOf(sub, target);
        if (removed) continue;
        let node = nodeId ? st.nodes.get(map.get(nodeId)) : null;
        if (!node && isComponentWithoutNode(sub, target)) continue;
        if (!node) {
            const used = [...new Set(mods.map(m => m.propertyPath))].filter(p => TRS_PROPS.has(p) || OBJECT_PROPS.has(p));
            if (!used.length) continue;
            const hasTrs = used.some(p => TRS_PROPS.has(p)), hasName = used.includes('m_Name');
            const isOfRenderer = !!soleMesh && used.every(p => RENDERER_PROPS.has(p));
            const isKnownRoot = target === rootTransformCorr || target === rootGoCorr || findDocument(sub, target)?.classId === '224';
            // An instance names its root, and places it: the first target with a name or a place is the root. Another
            // change goes there only when the prefab has no second object, and to the renderer only when it has no second one.
            const isRoot = isKnownRoot || (!rootListed && (hasTrs ? !rootTransformCorr && !rootTrsApplied
                : (hasName && !rootNameApplied) || ((isOfRenderer || map.size === 1) && !rootTransformCorr)));
            if (!isRoot && isOutdated(target, object)) continue;
            if (!isRoot) {
                if (hasTrs) stats[rootTransformCorr ? 'droppedDeepTrsOverrides' : 'modTargetConflicts']++;
                else stats.droppedDeepPropOverrides++;
                if (mods.some(m => m.propertyPath === 'm_IsActive' && !truthy01(m.value))) stats.droppedDeepActiveDisables++;
                leaveOverrideOut(noObjectFor(used.join(', '), object));
                continue;
            }
            if (hasTrs) rootTrsApplied = true;
            if (hasName) rootNameApplied = true;
            if (!isKnownRoot) stats.modTargetFallbacks++;
            node = isOfRenderer ? soleMesh : rootClone;
        }
        for (const m of mods) applyModification(node, m.propertyPath, m.value, type);
    }
    applyRemovals(st, sub, map, groupState.clones, mod, doc.anchor, leaveOverrideOut, isOutdated);
    if (outdatedIds.size) leaveOverrideOut(`No object has the id ${[...outdatedIds].join(' or ')}, so the change is left out; most likely an earlier version of the file had the object`);

    // Register for stripped-doc alias resolution (pass 4 of the container).
    if (!st.instanceClones) st.instanceClones = new Map();
    st.instanceClones.set(doc.anchor, { sub, map, groupClones: groupState.clones, rootCloneId, sourceGuid: srcGuid });
}

function applyLightModification(light, prop, value) {
    switch (prop) {
        case 'm_Enabled': light.enabled = truthy01(value); break;
        case 'm_Type': light.type = lightType(value); break;
        case 'm_Intensity': light.intensity = asNum(value, light.intensity); break;
        case 'm_Range': light.range = asNum(value, light.range); break;
        case 'm_Color.r': light.color[0] = asNum(value, light.color[0]); break;
        case 'm_Color.g': light.color[1] = asNum(value, light.color[1]); break;
        case 'm_Color.b': light.color[2] = asNum(value, light.color[2]); break;
        case 'm_Shadows.m_Type': light.shadows = truthy01(value); break;
        default: break; // cookie, flare, culling mask, baking, ... have no counterpart
    }
}

// `type` is the class of the component that the change names; undefined when no file lists it.
function applyModification(node, prop, value, type) {
    if (type === '108') {
        // Null when a prefab in between removed the light.
        if (node.light) applyLightModification(node.light, prop, value);
        return;
    }
    if (type === '114') {
        if (prop === 'm_AdditionalLightsShadowResolutionTier') node.urpShadowTier = asNum(value, null);
        return;
    }
    if (isSkipped(type)) {
        // A prefab in between can have removed the component.
        if (prop === 'm_Enabled' && Object.hasOwn(node.skippedComponents, type)) node.skippedComponents[type] = truthy01(value);
        return;
    }
    switch (prop) {
        case 'm_LocalPosition.x': node.pos[0] = asNum(value, node.pos[0]); break;
        case 'm_LocalPosition.y': node.pos[1] = asNum(value, node.pos[1]); break;
        case 'm_LocalPosition.z': node.pos[2] = asNum(value, node.pos[2]); break;
        case 'm_LocalRotation.x': node.rot[0] = asNum(value, node.rot[0]); break;
        case 'm_LocalRotation.y': node.rot[1] = asNum(value, node.rot[1]); break;
        case 'm_LocalRotation.z': node.rot[2] = asNum(value, node.rot[2]); break;
        case 'm_LocalRotation.w': node.rot[3] = asNum(value, node.rot[3]); break;
        case 'm_LocalScale.x': node.scale[0] = asNum(value, node.scale[0]); break;
        case 'm_LocalScale.y': node.scale[1] = asNum(value, node.scale[1]); break;
        case 'm_LocalScale.z': node.scale[2] = asNum(value, node.scale[2]); break;
        case 'm_Name': if (value) node.name = String(value); break;
        case 'm_IsActive': node.active = truthy01(value); break;
        case 'm_Enabled': node.rendererEnabled = truthy01(value); break;
        case 'm_CastShadows': node.castMode = asNum(value, 0); break;
        case 'm_ReceiveShadows': node.receiveShadows = truthy01(value); break;
        default: break; // m_RootOrder, hints, materials, ... ignored in v1
    }
}

// ------------------------------------------------------ emission -----------
function fmtF(v) {
    if (Number.isInteger(v)) return String(v);
    // Round-trippable but compact.
    return String(Math.round(v * 1e7) / 1e7);
}
const fmt3 = (a) => `(${fmtF(a[0])}, ${fmtF(a[1])}, ${fmtF(a[2])})`;
const fmt4 = (a) => `(${fmtF(a[0])}, ${fmtF(a[1])}, ${fmtF(a[2])}, ${fmtF(a[3])})`;
// Both engines are LH, Y-up, Z+ forward. FromTRS is LH: matrix * v == q.Rotate(v).
// Emit Unity quaternions as-is. conj() stays exported for tests that assert the
// old "store conj(q)" path is the wrong class.
const conj = (q) => [-q[0], -q[1], -q[2], q[3]];

// ---- transform convention ------------------------------------------------
// lh-v4: FromTRS(q) == R(q). Object and directional emit are identity.
// Engine lights shine along +Z (entity forward), same as Unity.
// Bump TRANSFORM_CONVENTION_VERSION (and the startup banner) on any
// intentional change to the convention.
const TRANSFORM_CONVENTION_VERSION = 'lh-v4 (R(q) engine, lights +Z)';

// Hamilton product (x,y,z,w arrays).
const qMul = (a, b) => [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
// Rotate vector v by quaternion q: v' = q * (v,0) * q^-1.
const qRotate = (q, v) => {
    const [x, y, z, w] = q;
    const uvx = y * v[2] - z * v[1], uvy = z * v[0] - x * v[2], uvz = x * v[1] - y * v[0];
    const uuvx = y * uvz - z * uvy, uuvy = z * uvx - x * uvz, uuvz = x * uvy - y * uvx;
    return [v[0] + 2 * (w * uvx + uuvx), v[1] + 2 * (w * uvy + uuvy), v[2] + 2 * (w * uvz + uuvz)];
};
// Kept for tests. Engine lights shine +Z; no Y-flip is applied on emit.
const kYFlip = [0, 1, 0, 0];

// Plain object and directional: Unity quaternion, unchanged.
const emitObjectQuat = (qUnity) => qUnity.slice();
const emitDirectionalQuat = (worldRot) => worldRot.slice();

// Compose a root->leaf chain of local {pos,rot,scale} nodes into a world
// {pos,rot,scl} (uniform-scale assumption is fine for light placement).
const composeWorldTRS = (chain) => {
    let pos = [0, 0, 0], rot = [0, 0, 0, 1], scl = [1, 1, 1];
    for (const c of chain) {
        const scaled = [c.pos[0] * scl[0], c.pos[1] * scl[1], c.pos[2] * scl[2]];
        const rotated = qRotate(rot, scaled);
        pos = [pos[0] + rotated[0], pos[1] + rotated[1], pos[2] + rotated[2]];
        rot = qMul(rot, c.rot);
        scl = [scl[0] * c.scale[0], scl[1] * c.scale[1], scl[2] * c.scale[2]];
    }
    return { pos, rot, scl };
};

const sanitizeName = (s) => s.replace(/["\\]/g, "'").replace(/[\r\n]/g, ' ');
// The FBX source-node name the engine matches submeshes against. Unity appends
// " (N)" to disambiguate duplicate GameObjects in a parent; the FBX node has no
// such suffix, so strip a single trailing " (N)" for the meshName selector only
// (Name.value keeps the full instance name for the hierarchy).
const withoutNumber = (s) => (s || '').replace(/ \(\d+\)$/, '');

// Ambient floor (opt-in AmbientLight component): the ADDITIVE analogue of the sky's
// multiplicative AmbientTint. Unity's flat/gradient ambient is display-referred fill light;
// we map it to a scene-linear irradiance floor added to the diffuse term (ibl.glsl
// GE_AmbientFloor). Intensity is the nit level Color x Intensity / 203 resolves to on the
// shared reference-white anchor (see AmbientLight.h). The 60-nit anchor comes from the
// gradient-sky finding that a full ambient around this level reads as a believable night
// fill; it is a per-scene art knob, not a physical derivation.
//   Unity m_AmbientMode: 0 = Skybox (omit — that ambient IS the sky IBL), 1 = Trilight/Gradient
//   -> Trilight, 3 = Flat/Color -> Flat (Unity stores the flat colour in m_AmbientSkyColor).
// This REPLACES the SkyEnvironment.AmbientTint* emission for these modes so a converted scene
// never carries a double ambient (multiplicative tint AND additive floor); the multiplicative
// AmbientTint stays a hand-authoring feature the converter simply no longer emits.
//
// Colour space: Unity's m_Ambient*Color RenderSettings fields serialize the colour PICKER'S
// sRGB-encoded floats, not linear light (established against a reference scene whose trilight
// channels serialized as EXACT 8-bit picker swatch fractions n/255 — display-referred values).
// AmbientLight colours are authored-linear (AmbientLight.h), so decode here, with the same
// LDR/HDR rule as linearizeUnityTint: swatches with every channel <= 1 decode per-channel,
// any channel > 1 means an HDR picker value already in linear working space — pass through.
// The decode lives HERE at emission, NOT in parseRenderSettings: isNight's 0.6 luminance
// threshold was calibrated on the display-referred (sRGB) values and must keep seeing them.
// Module-level (not an emitScene closure) so tests/ambient-linearization.test.mjs can guard
// the exact emitted numbers.
function linearizeAmbientColor(c) {
    if (c[0] > 1 || c[1] > 1 || c[2] > 1) return c; // HDR: already linear
    return [srgbToLinear(c[0]), srgbToLinear(c[1]), srgbToLinear(c[2])];
}

// ---- faithful Unity skybox (pipeline rationale + conventions: skybox.js) ---
// 8K equirect cap matches a common source at the equator exactly: a
// 2048px/face cubemap spans 4 faces around the horizon = 8192 texels. The
// actual width is min(cap, 4 * faceSize) — undersampling drops star points,
// oversampling wastes cook time and VRAM.
const kSkyboxEquirectMaxWidth = 8192;

// Resolve RenderSettings.m_SkyboxMaterial to a baked equirect .hdr in the
// project's Textures_Unity/, or null (with a warning) when the scene has no
// skybox, the material is not builtin Skybox/Cubemap over a DDS cubemap, or
// there is no project texture dir. On null the emitted scene simply keeps the
// procedural SkyEnvironment sky — the pre-skybox behavior, never a black dome.
// A .bake.json sidecar records the bake parameters so a re-run only skips the
// (slow, ~1 min) resample when source AND parameters are unchanged.
function resolveSceneSkybox(ctx) {
    const rs = ctx.renderSettings;
    if (!rs || !rs.skyboxGuid) return null;
    const entry = ctx.pkg.get(rs.skyboxGuid);
    if (!entry) {
        warn(`RenderSettings skybox material ${rs.skyboxGuid} not in package — procedural sky stays`, ctx.verbose);
        return null;
    }
    let mat = null;
    try { mat = skybox.parseUnitySkyboxMat(readAsset(entry, 'utf8')); }
    catch (e) { warn(`skybox material ${entry.assetPath} unreadable: ${reasonOf(e)}`, ctx.verbose); return null; }
    if (!mat || !mat.isBuiltinCubemap || !mat.texGuid) {
        warn(`skybox material ${entry.assetPath} is not builtin Skybox/Cubemap with a bound _Tex `
           + `(shader fileID ${mat ? mat.shaderFileId : '?'}) — procedural sky stays`, ctx.verbose);
        return null;
    }
    const texEntry = ctx.pkg.get(mat.texGuid);
    if (!texEntry) {
        warn(`skybox cubemap ${mat.texGuid} not in package — procedural sky stays`, ctx.verbose);
        return null;
    }
    if (!/\.dds$/i.test(texEntry.assetPath)) {
        warn(`skybox cubemap ${texEntry.assetPath}: only DDS cubemaps are supported — procedural sky stays`, ctx.verbose);
        return null;
    }
    if (!ctx.texCopyDir) {
        warn(`skybox conversion needs the project texture dir (run with --project, without --no-copy-textures)`, ctx.verbose);
        return null;
    }
    if (mat.rotationDegrees !== 0) {
        warn(`skybox _Rotation=${mat.rotationDegrees}: the Y-rotation sign parity between Unity's dome `
           + `rotation and Skybox.RotationDegrees is UNVERIFIED (no reference scene uses it) — verify visually`, ctx.verbose);
    }
    const stem = path.basename(texEntry.assetPath, path.extname(texEntry.assetPath));
    const outName = `${stem}_equirect.hdr`;
    const outAbs = path.join(ctx.texCopyDir, outName);
    const relPath = `${kTexCopyRel}/${outName}`;
    const mult = skybox.computeSkyboxMultiplier(mat.tint, mat.exposure);
    const srcAbs = path.join(texEntry.dir, 'asset');
    const metaAbs = outAbs + '.bake.json';
    const bakeParams = { maxWidth: kSkyboxEquirectMaxWidth, multiplier: mult, srcMtimeMs: 0 };
    try { bakeParams.srcMtimeMs = fs.statSync(srcAbs).mtimeMs; } catch (_) { /* stat at read below */ }
    let reused = false;
    try {
        const prior = JSON.parse(fs.readFileSync(metaAbs, 'utf8'));
        reused = fs.statSync(outAbs).size > 0 && JSON.stringify(prior) === JSON.stringify(bakeParams);
    } catch (_) { /* no sidecar/output -> bake */ }
    let stats = null;
    if (!reused) {
        console.error(`Skybox: baking ${texEntry.assetPath} -> ${relPath} `
                    + `(mult ${mult.map(fmtF).join('/')})...`);
        const t0 = Date.now();
        try {
            stats = skybox.convertDdsCubemapToEquirectHdr(
                readAsset(texEntry), outAbs, kSkyboxEquirectMaxWidth, mult);
        } catch (e) {
            warn(`skybox cubemap conversion failed: ${reasonOf(e)} — procedural sky stays`, ctx.verbose);
            return null;
        }
        writeFile(metaAbs, JSON.stringify(bakeParams));
        console.error(`Skybox: baked ${stats.faceSize}px/face -> ${stats.width}x${stats.height} `
                    + `in ${((Date.now() - t0) / 1000).toFixed(1)}s (mean L ${stats.meanLuminance.toExponential(3)}, `
                    + `peak L ${stats.maxLuminance.toFixed(4)} scene-linear)`);
    }
    recordOutput(ctx, outAbs, 'skybox');
    recordOutput(ctx, metaAbs, 'skybox');
    return { relPath, guid: deterministicGuid(relPath), rotationDegrees: mat.rotationDegrees, reused, stats };
}
function emitAmbientLightLines(rs, verbose) {
    const out = [];
    const kAmbientFloorNits = 60;
    // Day latent (same class as the daylight point-light branch in the light emitter): the
    // 60-nit anchor is a NIGHT operating point. No converted day scene uses ambientMode 1/3
    // yet; when one does, an additive 60-nit floor is imperceptible under a bright day sky
    // and is NOT a calibrated replacement for the multiplicative tint it displaces — warn
    // instead of inventing a day constant.
    const ambientEmitted = !!(rs && (rs.ambientMode === 1 || rs.ambientMode === 3));
    if (ambientEmitted && !rs.isNight) {
        warn(`day-scene ambient emission is uncalibrated: AmbientLight.Intensity is set to the `
           + `night ${kAmbientFloorNits}-nit anchor, which is imperceptible under a day sky — `
           + `tune AmbientLight.Intensity in the converted scene by hand`, verbose);
    }
    if (rs && rs.ambientMode === 1 && rs.ambientSky && rs.ambientEquator && rs.ambientGround) {
        out.push(`AmbientLight.Mode = 1`);
        out.push(`AmbientLight.SkyColor = ${fmt3(linearizeAmbientColor(rs.ambientSky))}`);
        out.push(`AmbientLight.EquatorColor = ${fmt3(linearizeAmbientColor(rs.ambientEquator))}`);
        out.push(`AmbientLight.GroundColor = ${fmt3(linearizeAmbientColor(rs.ambientGround))}`);
        out.push(`AmbientLight.Intensity = ${kAmbientFloorNits}`);
    } else if (rs && rs.ambientMode === 3 && rs.ambientSky) {
        out.push(`AmbientLight.Mode = 0`);
        out.push(`AmbientLight.Color = ${fmt3(linearizeAmbientColor(rs.ambientSky))}`);
        out.push(`AmbientLight.Intensity = ${kAmbientFloorNits}`);
    }
    return out;
}

// Without its model, a hat or a lamp on a bone would lie at the feet of the missing character.
function leaveOutOnBone(node, leaveOut) {
    const reason = 'the object is below a bone or a group of a skinned model, and the place of such a part is not known';
    if ((node.meshRef?.guid || node.meshPrimitive) && !node.skinned && node.rendererEnabled) leaveOut('mesh.leftOut', reason);
    if (node.light?.enabled && node.light.type) leaveOut('light.leftOut', reason);
    removeMesh(node);
    node.light = null;
}

const isUnmoved = ({ pos, rot, scale }) => [...pos, ...rot.slice(0, 3), ...scale.map(value => value - 1)].every(value => Math.abs(value) < 1e-6);

// A model whose only mesh is on an object at the place of the root, such as a mesh with levels below a group, becomes one object: the
// object of the mesh takes the place of the root.
function joinMeshToRoot(st, root) {
    const found = [];
    // False when something else is in the model, such as an object that the scene hangs in it.
    const collect = id => {
        const node = st.nodes.get(id);
        if (node.modelPart !== 'part' || node.light || node.problems.length || Object.values(node.skippedComponents).includes(true)) return false;
        if (node.meshRef || node.meshPrimitive) found.push(node);
        return node.children.every(collect);
    };
    if (root.meshRef || root.meshPrimitive || !root.children.every(collect) || found.length !== 1) return;
    const [mesh] = found, siblings = root.father ? st.nodes.get(root.father).children : st.rootIds;
    for (let node = mesh; node !== root; node = st.nodes.get(node.father)) if (!node.active || !isUnmoved(node)) return;
    const { name, active, pos, rot, scale, father, order, light, urpShadowTier, problems, skippedComponents } = root;
    Object.assign(mesh, { name, active, pos, rot, scale, father, order, light, urpShadowTier, problems, skippedComponents, children: [], modelPart: 'root' });
    siblings.splice(siblings.indexOf(root.id), 1, mesh.id);
}

function emitScene(ctx, st, sceneName) {
    const out = [];
    out.push(`[scene name="${sanitizeName(sceneName)}" version=1]`);
    out.push(`; Converted from Unity scene by openengine-unity-scene-converter`);
    out.push('');

    for (const node of [...st.nodes.values()]) if (node.modelPart === 'root') joinMeshToRoot(st, node);

    const emitted = {
        entities: 0, meshEntities: 0, groupEntities: 0, lights: 0, suppressedAdditionalLightShadows: 0,
        localShadowTiers: [0, 0, 0, 0], // shadowed locals emitted, indexed by engine tier (1=Low 2=Medium 3=High)
        resolvedMeshes: 0, unresolvedMeshes: 0, seededMeshes: 0, materialParts: 0, materialsBound: 0, hiddenSkyFx: 0,
        uniqueFbx: new Set(), unresolvedFbxStems: new Set(), seededFbxStems: new Set(),
        sunEntityId: null, environment: false,
        directionalsBeyondEngineCap: 0,
    };

    // keep = has a (convertible) mesh or light, or any descendant kept.
    const keepCache = new Map();
    // An object that is switched off is not in the scene, so nothing is missing there.
    const reportProblems = (nid, isOnBone = false) => {
        const n = st.nodes.get(nid);
        if (!n.active) return;
        const leaveOut = (kind, reason) => noteLeftOut(kind, objectPath(st, nid), reason, nid);
        for (const { kind, reason } of n.problems) leaveOut(kind, reason);
        if (isOnBone || n.isBone) leaveOutOnBone(n, leaveOut);
        for (const [classId, isOn] of Object.entries(n.skippedComponents)) if (isOn) leaveOut(...kSkippedComponents[classId]);
        if (n.light?.enabled && !n.light.type) leaveOut('light.leftOut', 'a spot light or an area light is not converted');
        const stored = lodSource.unsupportedBindings(n);
        if (stored.length) leaveOut('renderer.embeddedSource', `${stored.join(', ')}; renderer omitted`);
        for (const child of n.children) reportProblems(child, isOnBone || n.isBone);
    };
    for (const root of st.rootIds) reportProblems(root);
    const hasMesh = (n) => !lodSource.unsupportedBindings(n).length && ((n.meshRef?.guid && !n.skinned) || n.meshPrimitive);
    // The asset of an object's mesh and the name of the mesh in it. Null when one is missing, and the report names the object.
    const meshOf = (n) => {
        const { guid, fileID } = n.meshRef, where = objectPath(st, n.id);
        const ref = meshAssetOrLeaveOut(ctx, n.meshRef, where, n.id);
        const name = ref && (ref.meshName ?? convertOrLeaveOut(ctx, `${guid}/${fileID}/${n.meshName}`, 'mesh.leftOut', where, () => modelMeshName(ctx, n.meshRef, n.meshName), n.id));
        return ref && name !== null ? { ref, name } : null;
    };
    const isOn = (n) => n.active && (!n.father || isOn(st.nodes.get(n.father)));
    // Without a project folder no model is copied, so a model of the package is enough.
    const isShown = (n) => n.rendererEnabled && isOn(n)
        && !!(n.meshPrimitive || meshOf(n) || (!ctx.modelSeedDir && ctx.pkg.has(n.meshRef.guid)));
    const { later: laterLevels, unlikeFirst, biases } = lodSource.meshesOfLaterLevels(st, hasMesh, isShown);
    if (laterLevels.size) noteDropped('lodGroup.laterLevels', `${laterLevels.size} mesh object(s) of later levels left out: a mesh of the engine has its own levels`, ctx.verbose, laterLevels.size);
    const isMeshNode = (n) => hasMesh(n) && !laterLevels.has(n);
    for (const n of st.nodes.values())
        if (unlikeFirst.has(n) || (lodSource.hasOtherMaterial(Object.values(n.laterLevelMaterials), [n]) && isMeshNode(n) && isShown(n)))
            noteLeftOut('lodGroup.levelMaterial', objectPath(st, n.id), 'A later level has a material of its own, and the engine draws it with the material of the first level', n.id);
    const keep = (nid) => {
        if (keepCache.has(nid)) return keepCache.get(nid);
        const n = st.nodes.get(nid);
        let k = false;
        if (!n.active) {
            countSubtreeSkips(nid);
            k = false;
        } else {
            k = isMeshNode(n) || !!n.light?.type || n.children.some(keep);
        }
        keepCache.set(nid, k);
        return k;
    };
    const countSubtreeSkips = (nid) => {
        const n = st.nodes.get(nid);
        if (isMeshNode(n)) stats.skippedInactive++;
        n.children.forEach(countSubtreeSkips);
    };

    // World TRS by composing the parent chain (uniform-scale assumption is fine
    // for light placement). Used to emit directional lights unparented. The
    // composition math lives in module-level composeWorldTRS so the transform-
    // convention tests can exercise the exact emitted path.
    const worldTRS = (nid) => {
        const chain = [];
        for (let cur = nid; cur; cur = st.nodes.get(cur).father) chain.unshift(st.nodes.get(cur));
        return composeWorldTRS(chain);
    };

    // The engine lights up to 4 directional lights per world (the strongest,
    // per RenderServices::PackForwardLightDirectionals — luma x intensity
    // ordering; all converter-emitted directionals share the same Lux scale
    // and default range), with cascaded shadows from the primary only. Every
    // enabled directional is emitted enabled; this scan only picks the
    // STRONGEST one so the SkyEnvironment sun anchor and the engine's primary
    // shading/shadow pick coincide. Strength mirrors the engine's ordering;
    // ties keep the first in traversal order (the engine tie-break is the
    // lower entity id, i.e. emitted first).
    const kEngineDirectionalCap = 4;
    let strongestDirectionalNid = null;
    {
        const dirLuma = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
        const enabledDirs = [];
        const scanDirs = (nid) => {
            const n = st.nodes.get(nid);
            if (!n || !n.active) return; // inactive subtrees never emit
            if (n.light && n.light.type === 'directional' && n.light.enabled)
                enabledDirs.push({ nid, name: n.name || 'Unnamed', strength: dirLuma(n.light.color) * n.light.intensity });
            n.children.forEach(scanDirs);
        };
        for (const r of st.rootIds) scanDirs(r);
        if (enabledDirs.length > 0) {
            let best = enabledDirs[0];
            for (const d of enabledDirs) if (d.strength > best.strength) best = d;
            strongestDirectionalNid = best.nid;
        }
        if (enabledDirs.length > kEngineDirectionalCap) {
            emitted.directionalsBeyondEngineCap = enabledDirs.length - kEngineDirectionalCap;
            console.error(`NOTE: ${enabledDirs.length} enabled directionals; the engine lights the `
                + `strongest ${kEngineDirectionalCap} (shadows from the primary only) — the rest will not contribute`);
        }
    }

    let idCounter = 0;
    const emitNode = (nid, parentEntityId) => {
        if (!keep(nid)) return;
        const n = st.nodes.get(nid);
        const eid = 'e_' + (++idCounter);
        const isDirLight = !!(n.light && n.light.type === 'directional');
        // Directional lights: emit at top level with composed world TRS — the
        // sky/environment system only binds an UNPARENTED directional as the
        // sun, and Unity scenes routinely nest lights under group objects.
        // Object rotations pass through. Directional lights compose world TRS
        // (unparented sun anchor). Shine is +Z, same as Unity.
        let pos = n.pos, rot = emitObjectQuat(n.rot), scale = n.scale;
        let parentAttr = parentEntityId ? ` parent="${parentEntityId}"` : '';
        if (isDirLight) {
            const w = worldTRS(nid);
            pos = w.pos; scale = w.scl;
            rot = emitDirectionalQuat(w.rot);
            parentAttr = '';
        }
        // The size of a plane goes into the scale of its object, or into an entity of its own when objects are below it.
        const primitive = isMeshNode(n) ? n.meshPrimitive : null;
        const isPlaneApart = primitive === 'Plane' && n.children.some(keep);
        if (primitive === 'Plane' && !isPlaneApart) scale = [scale[0] * PLANE_SIZE, scale[1], scale[2] * PLANE_SIZE];
        out.push(`[entity id="${eid}"${parentAttr}]`);
        out.push(`Name.value = "${sanitizeName(n.name || 'Unnamed')}"`);
        out.push(`Transform.position = ${fmt3(pos)}`);
        out.push(`Transform.rotation = ${fmt4(rot)}`);
        out.push(`Transform.scale = ${fmt3(scale)}`);

        emitted.entities++;
        let wasMesh = false;
        let meshRef = null, meshBase = null; // set when a multi-material node needs sibling parts
        const emitPrimitive = () => {
            out.push(`MeshRenderer.meshPrimitive = ${primitive}`);
            emitMeshCommon(n, emitMaterialRef(n, 0));
        };
        if (primitive) {
            if (!isPlaneApart) emitPrimitive();
            wasMesh = !isPlaneApart;
        } else if (isMeshNode(n)) {
            emitted.uniqueFbx.add(n.meshRef?.guid);
            const mesh = meshOf(n);
            if (mesh) {
                const { ref, name: mn } = mesh;
                out.push(`MeshRenderer.meshAsset = [path="${ref.path}" guid="${ref.guid}"]`);
                // The engine takes the first mesh of the model when the name misses.
                // A model with one mesh ignores it, so it is safe to always emit.
                const partCount = ref.partCount ?? n.matCount;
                if (ref.meshName && Array.from({ length: partCount }, (_, i) => materialGuidAt(n, i)).some(g => !g))
                    noteDropped('mesh.defaultMaterials', `${n.meshRef.guid}/${n.meshRef.fileID}: inherited renderer defaults unavailable; unassigned slots retain GLB placeholders`, ctx.verbose);
                if ((partCount > 1 || ref.meshName) && mn) {
                    // Multi-material node: the FBX loader split it into <base>_0..
                    // <base>_{N-1}. A MeshRenderer binds ONE submesh, so bind part 0
                    // here (its submesh is named <base>_0, not the bare <base>) and
                    // emit sibling child entities for parts 1..N-1 below.
                    out.push(`MeshRenderer.meshName = "${mn}_0"`);
                    meshRef = ref; meshBase = mn;
                } else if (mn) {
                    out.push(`MeshRenderer.meshName = "${mn}"`);
                }
                emitMeshCommon(n, emitMaterialRef(n, 0));
                if (ref.seeded) {
                    emitted.seededMeshes++;
                    emitted.seededFbxStems.add(fbxStem(ctx, n.meshRef?.guid));
                } else {
                    emitted.resolvedMeshes++;
                }
                wasMesh = true;
            } else {
                const stem = fbxStem(ctx, n.meshRef?.guid), entry = ctx.pkg.get(n.meshRef?.guid);
                out.push(`; UNRESOLVED mesh asset: ${stem}${entry ? path.extname(entry.assetPath) : ''} (unity guid ${n.meshRef?.guid})`);
                emitted.unresolvedMeshes++;
                emitted.unresolvedFbxStems.add(stem);
            }
        }
        if (n.light?.type) {
            // Engine LightType: 0=Directional 1=Point. The engine is physical-by-
            // default (sky/exposure anchored around a ~100k-lux sun): directional
            // lights map to Lux (illuminance), point/spot lights to Candela
            // (luminous intensity) so they drive the physical inverse-square falloff.
            const isDir = n.light.type === 'directional';
            out.push(`Light.type = ${isDir ? 0 : 1}`);
            out.push(`Light.color = ${fmt3(n.light.color)}`);
            // Unity URP with physical light units OFF (every Synty pack) authors
            // intensity as a display-referred linear multiplier: BOTH directional
            // and punctual lights fold intensity straight into the light color, and
            // the punctual inverse-square term equals 1 at the 1 m reference
            // distance. So a directional and a point light of the SAME Unity
            // intensity deposit the same energy at 1 m. Mirror that in the engine's
            // physical units: anchor Unity intensity 1.0 to a per-scene reference
            // illuminance — full daylight (~100k lux) by day, a stylized moon
            // (~2k lux) at night, since night moonlight is authored ~1.5 and would
            // render as a blown-out day at the daylight scale — and use the SAME
            // anchor for directional (Lux) and punctual (Candela) lights. Anchoring
            // both to one scale keeps them physically consistent exactly as URP
            // does. This replaces the old hand-tuned 12000 cd/unit punctual
            // constant, which ran torches ~6x brighter than the moon, forced
            // auto-exposure to stop down, and had to be medicated by a scene
            // exposure-compensation cut.
            const kDaylightReferenceLux = 100000;
            const kMoonlightReferenceLux = 2000;
            const night = !!(ctx.renderSettings && ctx.renderSettings.isNight);
            const referenceScale = night ? kMoonlightReferenceLux : kDaylightReferenceLux;
            // No sampled day scene has point lights, so the daylight branch is
            // not proven on real content. It maps Unity
            // intensity 2 -> 200,000 cd (2x the sun's illuminance at 1 m) — faithful
            // to URP's own math but a hotspot under daytime auto-exposure. A day
            // scene that carries point lights needs a per-light cap or a validation
            // pass before it is converted.
            out.push(`Light.intensity = ${fmtF(n.light.intensity * referenceScale)}`);
            out.push(`Light.intensityUnit = ${isDir ? 'Lux' : 'Candela'}`);
            if (!isDir) out.push(`Light.range = ${fmtF(n.light.range)}`);
            // Local-light (point/spot) shadow policy (--local-shadows):
            //   faithful (default) — emit the source flag, plus a resolution
            //     tier for shadow-casting locals. A project's URP asset can
            //     render additional-light shadows (2048 atlas, tiers
            //     256/512/1024), and the engine draws a shadowed local light
            //     as a culled slot of the shared punctual atlas.
            //   off — castsShadows=false for every
            //     non-directional light, for scenes whose source pipeline
            //     really never rendered them (e.g. raw Synty packs, which ship
            //     no URP asset at all).
            // The directional sun's shadow flag passes through in both modes.
            const faithful = ctx.localShadows !== 'off';
            const castsShadows = isDir ? n.light.shadows : (faithful && n.light.shadows);
            out.push(`Light.castsShadows = ${castsShadows ? 'true' : 'false'}`);
            if (!isDir && n.light.shadows) {
                if (faithful) {
                    // Engine LightShadowTier (0=Inherit 1=Low 2=Medium 3=High)
                    // from URP's per-light tier (0/1/2 = low/medium/high);
                    // unset or custom tiers land on Medium.
                    const tier = n.urpShadowTier === 0 ? 1 : n.urpShadowTier === 2 ? 3 : 2;
                    out.push(`Light.shadowResolutionTier = ${tier}`);
                    emitted.localShadowTiers[tier]++;
                } else {
                    emitted.suppressedAdditionalLightShadows++;
                }
            }
            if (!n.light.enabled) out.push(`Light.enabled = false`);
            emitted.lights++;
            // The SkyEnvironment sun anchor binds the STRONGEST enabled
            // directional (luma x intensity, the strongestDirectionalNid scan
            // above) — the same light the engine picks as its shading/shadow
            // primary, so anchor and primary coincide by construction.
            if (isDir && n.light.enabled && nid === strongestDirectionalNid)
                emitted.sunEntityId = eid;
        }
        if (wasMesh) emitted.meshEntities++; else emitted.groupEntities++;
        out.push('');
        if (isPlaneApart) {
            out.push(`[entity id="e_${++idCounter}" parent="${eid}"]`);
            out.push(`Name.value = "${sanitizeName(n.name || 'Unnamed')} [plane]"`);
            out.push(`Transform.position = (0, 0, 0)`);
            out.push(`Transform.rotation = (0, 0, 0, 1)`);
            out.push(`Transform.scale = (${PLANE_SIZE}, 1, ${PLANE_SIZE})`);
            emitPrimitive();
            out.push('');
            emitted.entities++;
            emitted.meshEntities++;
        }
        // Sibling entities for the remaining material parts of a multi-material
        // mesh (parts 1..N-1). They parent to this entity with an identity local
        // transform (co-located) and inherit its render flags; each binds one
        // submesh by its <base>_<k> name.
        if (meshRef && meshBase) {
            for (let k = 1; k < (meshRef.partCount ?? n.matCount); ++k) {
                const peid = 'e_' + (++idCounter);
                out.push(`[entity id="${peid}" parent="${eid}"]`);
                out.push(`Name.value = "${sanitizeName(n.name || 'Unnamed')} [mat ${k}]"`);
                out.push(`Transform.position = (0, 0, 0)`);
                out.push(`Transform.rotation = (0, 0, 0, 1)`);
                out.push(`Transform.scale = (1, 1, 1)`);
                out.push(`MeshRenderer.meshAsset = [path="${meshRef.path}" guid="${meshRef.guid}"]`);
                out.push(`MeshRenderer.meshName = "${meshBase}_${k}"`);
                emitMeshCommon(n, emitMaterialRef(n, k));
                out.push('');
                emitted.entities++;
                emitted.meshEntities++;
                emitted.resolvedMeshes++;
                emitted.materialParts++;
            }
        }
        for (const c of n.children) emitNode(c, eid);
    };
    // Unity's cast mode: 0 off, 1 on, 2 two-sided, 3 shadows only.
    const twoSidedCasters = new Set();
    const emitMeshCommon = (n, hidden) => {
        if (n.castMode === 2) twoSidedCasters.add(n);
        out.push(`MeshRenderer.shadowCasting = ${n.castMode === 0 ? 'Off' : n.castMode === 3 ? 'ShadowsOnly' : 'On'}`);
        out.push(`MeshRenderer.receiveShadows = ${n.receiveShadows ? 'true' : 'false'}`);
        if (!n.rendererEnabled || hidden) out.push(`MeshRenderer.enabled = false`);
        if (biases.get(n)) out.push(`LODGroup.bias = ${fmtF(biases.get(n))}`);
    };
    // Bind the .material generated from the Unity material at submesh slot `slot`.
    // Emitted before the render flags so the canonical `material` property is
    // grouped with meshAsset/meshName. Path-form ref: SceneIO derives the guid
    // from the authored path (the freshly generated asset is not yet scanned).
    // Returns true when the slot's Unity material is a hideMesh family (sky FX
    // the engine owns, or unmappable FX whose FBX-default render is garbage) —
    // the caller then disables the renderer instead of drawing a wrong mesh.
    const emitMaterialRef = (n, slot) => {
        const ug = remapPropWaterSubmesh(n, materialGuidAt(n, slot));
        if (!ug || ug === n.meshRef?.guid) return false; // the mesh has the materials of its own model
        const file = ctx.pkg.get(ug)?.assetPath;
        const m = convertOrLeaveOut(ctx, ug, 'material.leftOut', file ?? objectPath(st, n.id), () => resolveMaterial(ctx, ug), file ?? n.id);
        if (m) {
            out.push(`MeshRenderer.material = [path="${m.path}" guid="${m.guid}"]`);
            emitted.materialsBound++;
        }
        const hidden = ctx.matHide.has(ug);
        if (hidden) emitted.hiddenSkyFx++;
        if (ctx.matHide.get(ug)) noteLeftOut('mesh.hidden', objectPath(st, n.id), ctx.matHide.get(ug), n.id);
        return hidden;
    };

    for (const r of st.rootIds) emitNode(r, null);
    if (twoSidedCasters.size)
        noteDropped('renderer.shadowCasting', `two-sided on ${twoSidedCasters.size} mesh(es), written as On: a side that the material culls casts no shadow`, ctx.verbose, twoSidedCasters.size);

    // Ambient/sky: this engine has NO flat ambient — all ambient light is
    // sky-derived IBL irradiance, and the sky only exists via a SkyEnvironment
    // component (see the editor's SeedDefaultSceneEntities). Unity scenes get
    // their fill light from skybox ambient GI, so a converted scene without
    // this entity renders shadowed surfaces pitch black. Emit the default-
    // scene environment pair: a SkyEnvironment linked to the converted sun
    // (TimeOfDayDrivesSunLight=false so the sky follows the AUTHORED sun
    // instead of rotating it to noon) + a global post-process volume carrying
    // the look the source's Tonemapping override maps to.
    if (emitted.sunEntityId) {
        out.push(`[entity id="e_${++idCounter}"]`);
        out.push(`Name.value = "Sky Environment"`);
        out.push(`Transform.position = (0, 0, 0)`);
        out.push(`Transform.rotation = (0, 0, 0, 1)`);
        out.push(`Transform.scale = (1, 1, 1)`);
        out.push(`SkyEnvironment.SunLight = "${emitted.sunEntityId}"`);
        out.push(`SkyEnvironment.TimeOfDayDrivesSunLight = false`);
        out.push(...emitAmbientLightLines(ctx.renderSettings, ctx.verbose));
        // Night sky/IBL trim used to be emitted here (SkyExposureTrim = 2,
        // IblIntensity = 0.4). Removed: dimming the sky/IBL is pixel-inert under
        // auto-exposure (the meter re-normalizes it) — the lever that survives
        // metering is the negative exposure bias below. Both now stay at their
        // SkyEnvironment defaults (IblIntensity 1.0, SkyExposureTrim 0; see
        // SkyEnvironment.h), giving the moonlit surfaces their full IBL fill,
        // which is what the physical-unit punctual lights are balanced against.
        out.push('');
        out.push(`[entity id="e_${++idCounter}"]`);
        out.push(`Name.value = "Post Process Volume"`);
        out.push(`Transform.position = (0, 0, 0)`);
        out.push(`Transform.rotation = (0, 0, 0, 1)`);
        out.push(`Transform.scale = (1, 1, 1)`);
        out.push(`PostProcessVolume.enabled = true`);
        out.push(`PostProcessVolume.isGlobal = true`);
        out.push(`PostProcessVolume.look = ${lookForTonemapping((ctx.volumeOverrides || {}).Tonemapping, ctx.verbose)}`);
        // Night operating-point bias. Dimming the
        // sky/IBL/moon is pixel-inert under auto-exposure (the meter re-normalizes
        // it away), and SkyExposureTrim +2 is the clamp ceiling but still leaves
        // night reading washed-out. The lever that survives metering is a NEGATIVE
        // exposure compensation: it folds into the auto-exposure key
        // (RenderExtractionSystem::applyCameraExposure), lowering the metered
        // operating point so the whole frame resolves darker instead of being
        // gained back up. This is a physical pipeline term (EV stops); the artistic
        // license is the value. Emitted as an ExposureAdjustmentEffect on the global
        // volume so it also drives camera-less views (the editor Scene View).
        // Unity's ColorAdjustments postExposure (EV) folds into the same
        // compensation term — both are photographic stops on the metered key.
        const vol = ctx.volumeOverrides || {};
        const colAdj = (vol.ColorAdjustments && vol.ColorAdjustments.active) ? vol.ColorAdjustments : null;
        const colAdjPostExposureEv = (colAdj && typeof colAdj.postExposure === 'number') ? colAdj.postExposure : 0;
        if (ctx.renderSettings && ctx.renderSettings.isNight) {
            // Night scenes span an extreme dynamic range: dim moonlit surfaces + a near-black
            // sky + a few bright torch/window emissives + the authored purple ambient wash.
            // Auto-exposure meters the whole frame, so the operating point SWINGS with camera
            // framing -- wide vantages that see more dark sky drive the gain to the MinEv floor
            // and blow the lit surfaces and the purple ambient to WHITE; tighter framings crush
            // to black. A negative ExposureCompensation shifts the metering key (it IS effective
            // -- the histogram meters un-exposed luminance, so a key shift lowers the whole frame
            // persistently), but it does NOT remove the framing swing, so the wash returns at
            // other vantages. The lever that removes the camera dependence is PINNING the adapted
            // EV: ClampMin == ClampMax collapses the adaptation envelope to a single EV (see
            // ExposureAdjustmentEffect.h). A pinned night EV reads correctly
            // at all distances where Auto blew out, and the purple ambient survives at every vantage.
            //
            // Art-tunable per scene (the pipeline term is physical EV stops; the value is license):
            // brighter night scenes (snow/ice) read well near 8; darker forest interiors near 6.5-7.
            // 7.5 is the balanced default. Unity's ColorAdjustments.postExposure (a brighten in
            // stops) folds into the pin as a lower EV so the authored intent survives -- once
            // min == max the compensation term itself is clamped out.
            const kNightPinnedEv100 = 7.5;
            const pinnedEv = kNightPinnedEv100 - colAdjPostExposureEv;
            out.push(`ExposureAdjustmentEffect.enabled = true`);
            out.push(`ExposureAdjustmentEffect.clampMin = true`);
            out.push(`ExposureAdjustmentEffect.minEv = ${fmtF(pinnedEv)}`);
            out.push(`ExposureAdjustmentEffect.clampMax = true`);
            out.push(`ExposureAdjustmentEffect.maxEv = ${fmtF(pinnedEv)}`);
        } else if (colAdjPostExposureEv !== 0) {
            // Day scenes keep auto-exposure; carry Unity's ColorAdjustments.postExposure as a
            // metering-key compensation (photographic stops on the metered operating point).
            out.push(`ExposureAdjustmentEffect.enabled = true`);
            out.push(`ExposureAdjustmentEffect.compensation = ${fmtF(colAdjPostExposureEv)}`);
        }
        // URP Bloom -> BloomEffect. Both apply after exposure / before
        // tonemap on scene-linear HDR (URP: LDR white = 1.0; engine: 203-nit
        // paperwhite = 1.0), so intensity carries over directly. Threshold
        // does NOT carry raw: URP stores it as a GAMMA-space number and
        // converts at dispatch (BloomPostProcessPass.cs: `threshold =
        // Mathf.GammaToLinearSpace(bloom.threshold.value)`; knee hardcoded
        // 0.5*threshold, both linear). 0.8 gamma is 0.604 linear: the raw
        // number would start the engine's bloom ~32% too high. Convert first,
        // then mirror the knee.
        // URP `scatter` (upsample mip blend = lerp(0.05, 0.95, scatter)) maps
        // 1:1 to BloomEffect.Scatter, which IS the engine's dual-filter upsample
        // blend (default 0.5 = the old fixed pyramid). Emit the URP-mapped blend
        // so the halo width matches Unity (their scatter 1.0 -> 0.95, URP default
        // 0.7 -> 0.68). Lens dirt is a non-physical smudge overlay, skipped.
        const bloom = (vol.Bloom && vol.Bloom.active) ? vol.Bloom : null;
        if (bloom && (bloom.intensity || 0) > 0) {
            const kUrpBloomDefaultThreshold = 0.9;
            const kUrpBloomDefaultScatter = 0.7;
            const thrGamma = typeof bloom.threshold === 'number' ? bloom.threshold : kUrpBloomDefaultThreshold;
            const thr = srgbToLinear(thrGamma);
            const scatter = typeof bloom.scatter === 'number' ? bloom.scatter : kUrpBloomDefaultScatter;
            out.push(`BloomEffect.enabled = true`);
            out.push(`BloomEffect.threshold = ${fmtF(thr)}`);
            out.push(`BloomEffect.knee = ${fmtF(0.5 * thr)}`);
            out.push(`BloomEffect.intensity = ${fmtF(bloom.intensity)}`);
            out.push(`BloomEffect.scatter = ${fmtF(0.05 + 0.9 * scatter)}`);
            if (bloom.dirtIntensity)
                warn(`volume Bloom lens-dirt (intensity ${bloom.dirtIntensity}) not translated (non-physical overlay; URP adds dirtTex * intensity * bloom on top of the bloom term)`, ctx.verbose);
        }
        // Unity colour grade -> the native ColorGradeEffect (unified
        // three-way log corrector). ShadowsMidtonesHighlights and LiftGammaGain
        // map to the three bands (below); ColorAdjustments contrast/saturation map
        // to the global knobs. All emit into ONE ColorGradeEffect block.
        const cgLines = [];

        // SMH / LGG -> native bands, graded before the tonemap. Never a .cube
        // bake: CubeLutEffect runs after the filmic tonemap, where an SMH gain
        // lifts the whole shoulder to white.
        const smh = (vol.ShadowsMidtonesHighlights && vol.ShadowsMidtonesHighlights.active)
            ? vol.ShadowsMidtonesHighlights : null;
        const smhLive = smh && [smh.shadows, smh.midtones, smh.highlights].some(w => Array.isArray(w) && !isIdentityWheel(w));
        const lgg = (vol.LiftGammaGain && vol.LiftGammaGain.active) ? vol.LiftGammaGain : null;
        const lggLive = lgg && [lgg.lift, lgg.gamma, lgg.gain].some(w => Array.isArray(w) && !isIdentityWheel(w));

        // URP ColorLookup (user 2D strip LUT) -> CubeLutEffect. Semantics from
        // core Color.hlsl ApplyColorGrading: the user LUT is sampled over
        // sRGB-ENCODED display color and lerped by `contribution`
        // (input = lerp(input, lut(sRGB(input)), contribution), then back to
        // linear) — exactly CubeLutEffect at the stage Finish with a LUT asset
        // of Rec.709 / sRGB input encoding and intensity = contribution.
        // Only divergence: URP lerps in the sRGB domain, the engine lerps in linear after decode — identical at 0/1,
        // sub-1% mid-blend. URP's IsActive gate (contribution > 0 AND a valid
        // LUT texture; contribution DEFAULTS to 0) makes texture-only or
        // zero-contribution authoring inert in Unity too — inert configs skip
        // silently; real translation failures become drop notes.
        {
            const lookup = (vol.ColorLookup && vol.ColorLookup.active) ? vol.ColorLookup : null;
            const rawContrib = lookup && typeof lookup.contribution === 'number' ? lookup.contribution : 0;
            const contrib = rawContrib > 1 ? 1 : rawContrib; // ClampedFloatParameter [0,1]
            const texGuid = lookup && typeof lookup.texture === 'string'
                ? ((lookup.texture.match(/guid:\s*([0-9a-fA-F]{32})/) || [])[1] || '').toLowerCase() : '';
            if (lookup && contrib > 0 && texGuid) {
                const entry = ctx.pkg ? ctx.pkg.get(texGuid) : null;
                const ext = entry ? path.extname(entry.assetPath).toLowerCase() : '';
                if (!ctx.projectDir) {
                    noteDropped('volume grade', 'ColorLookup (needs --project to write the transcoded .cube LUT)', ctx.verbose);
                } else if (!entry) {
                    noteDropped('volume grade', `ColorLookup (LUT texture ${texGuid} not found in the package)`, ctx.verbose);
                } else if (ext !== '.png') {
                    noteDropped('volume grade', `ColorLookup (LUT texture format '${ext}' not supported yet; PNG strips only)`, ctx.verbose);
                } else {
                    try {
                        const img = decodePng(readAsset(entry));
                        if (img.width !== img.height * img.height)
                            throw new Error(`${img.width}x${img.height} is not a LUT strip (width must equal height^2)`);
                        // ASSET-ROOT-relative name, same rule as the SMH bake below.
                        const lutName = `${sceneName}_lookup_lut.cube`;
                        const lutAbs = path.join(ctx.projectDir, 'assets', lutName);
                        bakeLookupCubeLut(img, lutAbs);
                        recordOutput(ctx, lutAbs, 'lut');
                        out.push(`CubeLutEffect.enabled = true`);
                        out.push(`CubeLutEffect.intensity = ${fmtF(contrib)}`);
                        // A display LUT, after the look. Its title names sRGB, so the import proposes that encoding.
                        out.push(`CubeLutEffect.stage = Finish`);
                        out.push(`CubeLutEffect.lutAsset = [path="${lutName}" guid=""]`);
                        warn(`volume ColorLookup ${path.basename(entry.assetPath)} (${img.height}^3 strip) -> assets/${lutName}, contribution ${fmtF(contrib)}`, ctx.verbose);
                    } catch (err) {
                        noteDropped('volume grade', `ColorLookup (${path.basename(entry.assetPath)}: ${reasonOf(err)})`, ctx.verbose);
                    }
                }
            }
        }

        // Native three-way bands need no --project dir (no file is written),
        // so SMH/LGG carry for pkg-only runs too.
        let bands = null;
        if (smhLive) bands = smhToBands(smh);
        if (lggLive) bands = bands ? addBands(bands, lggToBands(lgg)) : lggToBands(lgg);
        if (bands && !bandsAreNeutral(bands)) {
            cgLines.push(...emitColorGradeBandLines(bands));
            if (smhLive) {
                // Carry URP's band partition too (see smhLimitsToNative for the
                // domain mapping). LGG-only volumes keep the native defaults —
                // URP LGG is unbanded, so there is no partition to transfer.
                const lim = smhLimitsToNative(smh);
                cgLines.push(`ColorGradeEffect.shadowsStart = ${fmtF(lim.shadowsStart)}`);
                cgLines.push(`ColorGradeEffect.shadowsEnd = ${fmtF(lim.shadowsEnd)}`);
                cgLines.push(`ColorGradeEffect.highlightsStart = ${fmtF(lim.highlightsStart)}`);
                cgLines.push(`ColorGradeEffect.highlightsEnd = ${fmtF(lim.highlightsEnd)}`);
            }
            warn(`volume grade: ${[smhLive && 'ShadowsMidtonesHighlights', lggLive && 'LiftGammaGain'].filter(Boolean).join(' + ')} -> native ColorGradeEffect three-way bands`, ctx.verbose);
        }

        // ColorAdjustments contrast/saturation are percentage offsets (-100..100
        // around 0); ColorGradeEffect uses multipliers around 1, both graded in HDR
        // before the tonemap. Saturation carries 1:1 (luma-weighted lerp in both).
        // Contrast carries the FULL percentage: the engine grades contrast in LOG
        // space around encoded mid-grey (kPivot = EncodeGradeLog(0.18) = 0.4136 =
        // ACEScc mid-grey), the SAME space and pivot URP uses (contrast = 1 +
        // pct/100). The old converter HALVED it (/200) to compensate for the
        // then-linear ColorGradeEffect pivot (linear-around-0.5 crushed scene-
        // referred shadows ~2x too hard); the log-space unification removes that
        // mismatch, so the /200 workaround is retired -> /100 (exact URP match).
        if (colAdj) {
            if (typeof colAdj.contrast === 'number' && colAdj.contrast !== 0)
                cgLines.push(`ColorGradeEffect.contrast = ${fmtF(1 + colAdj.contrast / 100)}`);
            if (typeof colAdj.saturation === 'number' && colAdj.saturation !== 0)
                cgLines.push(`ColorGradeEffect.saturation = ${fmtF(1 + colAdj.saturation / 100)}`);
            // Hue Shift carries 1:1 in degrees: both ends are an HSV rotation at
            // the tail of the grade chain (engine: after the corrector; URP: after
            // its trackball/LGG block).
            if (typeof colAdj.hueShift === 'number' && colAdj.hueShift !== 0)
                cgLines.push(`ColorGradeEffect.hueShift = ${fmtF(colAdj.hueShift)}`);
        }

        // URP WhiteBalance -> the grade block's temperature/tint, same -100..100
        // ranges. The engine adapts from the named light at the head of the grade
        // chain with its own method, so the look is close and not equal.
        const wb = (vol.WhiteBalance && vol.WhiteBalance.active) ? vol.WhiteBalance : null;
        if (wb) {
            if (typeof wb.temperature === 'number' && wb.temperature !== 0)
                cgLines.push(`ColorGradeEffect.temperature = ${fmtF(wb.temperature)}`);
            if (typeof wb.tint === 'number' && wb.tint !== 0)
                cgLines.push(`ColorGradeEffect.tint = ${fmtF(wb.tint)}`);
        }

        if (cgLines.length) {
            out.push(`ColorGradeEffect.enabled = true`);
            // Grade in log (the engine's default) — matches Unity's ACEScc log grading.
            out.push(`ColorGradeEffect.gradeInLog = true`);
            out.push(...cgLines);
        }

        // ColorAdjustments.colorFilter -> ColorFilterEffect. Both are an unclipped
        // multiplier on pre-tonemap HDR color in the grade chain (the engine
        // filter runs inside hdr_color_fx's post-exposure block, URP's filter
        // slot). Unity stores the picker color; URP applies .value.linear, so the
        // channels carry through srgbToLinear. Multiply/intensity-1 defaults of
        // ColorFilterEffect match URP's plain multiply — only enabled + color emit.
        // (rgb-only identity check: colorFilter is a COLOR, so its alpha is not a
        // wheel w-offset — isIdentityWheel would treat opaque white as authored.)
        const cf = (colAdj && Array.isArray(colAdj.colorFilter)) ? colAdj.colorFilter : null;
        if (cf && [0, 1, 2].some(i => Math.abs(cf[i] - 1) >= 1e-4)) {
            out.push(`ColorFilterEffect.enabled = true`);
            out.push(`ColorFilterEffect.colorR = ${fmtF(srgbToLinear(cf[0]))}`);
            out.push(`ColorFilterEffect.colorG = ${fmtF(srgbToLinear(cf[1]))}`);
            out.push(`ColorFilterEffect.colorB = ${fmtF(srgbToLinear(cf[2]))}`);
        }
        // URP SSAO renderer feature (--unity-project) -> engine GTAO.
        // URP: ao = pow(saturate(occ * Intensity * falloff * rcpSamples), 0.6)
        // — Intensity scales the occlusion amount ~linearly below saturation.
        // Engine GTAO Intensity is a pow() on visibility (1 = physical); for
        // shallow occlusion v^k ≈ 1 - k(1-v), the same first-order weakening,
        // so Intensity and Radius carry 1:1 (radius is world-space metres in
        // both). DirectLightingStrength has no engine analog (GTAO gates
        // ambient only) — skipped. Without this the converted scene runs NO
        // AO at all (engine AOIntensity defaults to 0 = node disabled) while
        // the Unity demo renders with SSAO on.
        const ssao = ctx.projectPipeline && ctx.projectPipeline.ssao;
        if (ssao && ssao.enabled && (ssao.intensity || 0) > 0) {
            out.push(`AmbientOcclusionEffect.enabled = true`);
            out.push(`AmbientOcclusionEffect.intensity = ${fmtF(ssao.intensity)}`);
            if (typeof ssao.radius === 'number')
                out.push(`AmbientOcclusionEffect.radius = ${fmtF(ssao.radius)}`);
        }
        // (ShadowsMidtonesHighlights / LiftGammaGain are mapped to native
        // ColorGradeEffect bands in the unified colour-grade block above.)
        // URP Vignette -> VignetteEffect. URP applies it before the tonemap, the engine after it.
        // The controls have the same names and ranges, and the engine darkens with the falloff of a
        // lens, so the look is close and not equal.
        const vig = (vol.Vignette && vol.Vignette.active) ? vol.Vignette : null;
        if (vig && (vig.intensity || 0) > 0) {
            out.push(`VignetteEffect.enabled = true`);
            out.push(`VignetteEffect.intensity = ${fmtF(vig.intensity)}`);
            out.push(`VignetteEffect.smoothness = ${fmtF(typeof vig.smoothness === 'number' ? vig.smoothness : 0.2)}`);
            if (vig.rounded)
                out.push(`VignetteEffect.rounded = true`);
            // Black is the default in both. The channels carry without a conversion; the engine reads
            // them as linear and does not use the alpha.
            if (Array.isArray(vig.color) && (vig.color[0] > 0 || vig.color[1] > 0 || vig.color[2] > 0))
                out.push(`VignetteEffect.color = (${vig.color.slice(0, 3).map(fmtF).join(', ')}, 1)`);
        }
        // URP ChromaticAberration -> ChromaticAberrationEffect (LDR stack, same
        // slot as URP's uber-post lens pass). Unity's `intensity` is a normalized
        // [0,1] ClampedFloatParameter whose screen offset is resolution-RELATIVE
        // (URP spreads samples by intensity * 0.05 of screen width); the engine's
        // Intensity is the max red/blue separation in ABSOLUTE pixels, clamped
        // [0, kIntensityMax]. There is no unit-exact conversion without assuming a
        // target resolution, so map the normalized range onto the engine's full
        // pixel range (off->off, max->max, linear between): faithful in intent and
        // proportion. The exact pixel scale is not calibrated: the shipped Synty
        // packs author no CA, so this path is inert for them. Only emit when actually authored.
        const kEngineCaIntensityMax = 12; // ChromaticAberrationEffect::kIntensityMax
        const ca = (vol.ChromaticAberration && vol.ChromaticAberration.active) ? vol.ChromaticAberration : null;
        if (ca && typeof ca.intensity === 'number' && ca.intensity > 0) {
            const px = Math.min(kEngineCaIntensityMax, Math.max(0, ca.intensity * kEngineCaIntensityMax));
            out.push(`ChromaticAberrationEffect.enabled = true`);
            out.push(`ChromaticAberrationEffect.intensity = ${fmtF(px)}`);
        }
        // Honest drop reporting. Everything above is what the converter KNOWS how
        // to translate; anything else the user authored in the volume is dropped.
        // Enumerate every parsed override (parseVolumeProfile keeps only fields the
        // user explicitly set, m_OverrideState=1) and record the ones with no
        // engine mapping so the final report can list what didn't carry over.
        // Keyed off the actual profile contents, not a hand-maintained deny-list,
        // so a newly-authored SplitToning/ChannelMixer/ColorCurves is never
        // silently swallowed the way the old fixed list swallowed everything but
        // three names.
        const kTranslatedVolumeComponents = new Set([
            'ColorAdjustments',            // postExposure/contrast/saturation/hueShift/colorFilter
            'WhiteBalance',                // -> ColorGradeEffect temperature/tint
            'Bloom', 'Vignette', 'ChromaticAberration',
            'ShadowsMidtonesHighlights',   // -> native ColorGradeEffect bands
            'LiftGammaGain',               // -> native ColorGradeEffect bands via ASC CDL
            'Tonemapping',                 // -> PostProcessVolume.look (lookForTonemapping)
            'ColorLookup',                 // -> CubeLutEffect (strip -> .cube transcode; failures noteDropped above)
        ]);
        const componentHasEffect = (comp) => Object.entries(comp).some(([k, v]) => k !== 'active'
            && (Array.isArray(v) ? !isIdentityWheel(v)
                : typeof v === 'number' ? v !== 0
                : typeof v === 'string' ? v.length > 0 : false));
        for (const [name, comp] of Object.entries(vol)) {
            if (!comp || !comp.active || kTranslatedVolumeComponents.has(name)) continue;
            if (componentHasEffect(comp))
                noteDropped('volume grade', `${name} (authored override, no engine mapping yet)`, ctx.verbose);
        }
        // Sub-settings of components we translate only partially.
        if (bloom && Array.isArray(bloom.tint) && !isIdentityWheel(bloom.tint))
            noteDropped('volume grade', 'Bloom.tint (colored bloom; BloomEffect has no tint channel yet)', ctx.verbose);
        // Distance fog. Unity's linear distance fog -> the engine's
        // analytical HeightFogEffect, DISTANCE term only. Unity linear fog has no
        // height or sun-scatter component, so we emit neither (the ambient fill
        // stays sky-IBL + exposure — never a flat fog/ambient term). MinDistance =
        // Unity fogStart keeps the near field untouched; the ramp smooths across
        // [fogStart, fogEnd]; Emissive carries Unity's authored fog colour verbatim
        // (a render-setting colour, linear like the light/ambient colours read
        // above). Amplitude (intensity/density/opacity) uses the engine's shipped
        // Night-fog values so the haze reads as mood, not a wash. Emitted only when
        // Unity fog is on.
        const rsFog = ctx.renderSettings;
        if (rsFog && rsFog.fogEnabled && rsFog.fogColor) {
            const near = Math.max(0, rsFog.fogStart);
            // Linear mode carries start/end directly; exp/exp-squared modes have no
            // range, so approximate one from density (~3 optical depths) to keep the
            // mood translating. Mode 1 is Linear.
            const far = rsFog.fogMode === 1
                ? Math.max(near + 1, rsFog.fogEnd)
                : Math.max(near + 1, 3.0 / Math.max(rsFog.fogDensity, 1e-4));
            // A SHORT onset (a fraction of the span) keeps the optical-depth ramp
            // roughly linear from fogStart->fogEnd, matching Unity's linear fog; a
            // long smoothLength (== the full span) dumps the whole cubic ease-in near
            // the far plane and reads as almost no haze until the horizon.
            const onset = Math.max(10, (far - near) / 8);
            out.push(`HeightFogEffect.enabled = true`);
            out.push(`HeightFogEffect.distanceFogEnabled = true`);
            out.push(`HeightFogEffect.heightFogEnabled = false`);
            out.push(`HeightFogEffect.minDistance = ${fmtF(near)}`);
            out.push(`HeightFogEffect.smoothLength = ${fmtF(onset)}`);
            out.push(`HeightFogEffect.maxDistance = ${fmtF(far)}`);
            // density/intensity/maxOpacity chosen (warehouse A/B) so the haze reaches
            // its ~half-max cap around Unity's fogEnd — mirroring Unity's "fully
            // fogged by fogEnd" intent while the cap stops it washing the frame.
            out.push(`HeightFogEffect.intensity = 0.8`);
            out.push(`HeightFogEffect.density = 0.5`);
            out.push(`HeightFogEffect.maxOpacity = 0.5`);
            out.push(`HeightFogEffect.emissive = ${fmt3(rsFog.fogColor)}`);
            out.push(`HeightFogEffect.gradientMode = 0`);
            out.push(`HeightFogEffect.trackDirectionalLight = false`);
            out.push(`HeightFogEffect.noiseEnabled = false`);
            out.push(`HeightFogEffect.skyEnabled = false`);
            out.push(`HeightFogEffect.useTimeOfDay = false`);
        }
        // URP shadow distance -> ShadowSettingsEffect on the global volume. This is a
        // per-world override of the ShadowMap render node's blueprint: it drives the
        // directional cascade fit for the whole scene (and camera-less views like the
        // editor Scene View). Only MaxShadowDistance maps 1:1 from Unity — it's in
        // world meters, same as ours. A demo scene has 50m vs the engine
        // blueprint's 200m: a deliberate look lever (sharper near shadows + a large GPU saving from
        // tighter cascades).
        //
        // Cascade SPLITS: Unity authors 3 explicit split distances. The engine
        // partitions with a single split-lambda blend between uniform (0) and
        // logarithmic (1). Least-squares fitting lambda to a demo scene's splits
        // lands at ~0.38 (raw 0.01 scene-view near) .. ~0.52 (SDSM-tightened near);
        // 0.45 is the representative compromise (per-split residual < ~1.4m). We do NOT
        // reproduce the 3 splits exactly — that needs explicit-split support in
        // ComputeSplits, out of scope here.
        //
        // BIASES: Unity's depth/normal bias are in shadow-map TEXEL / slope units, NOT
        // transferable to ours (DepthBias is an NDC receiver offset; NormalBias is a
        // world-space normal offset). So we DON'T copy Unity's 0.1/0.5 raw — we keep the
        // engine's proven values (the current ForwardPlus .rendergraph baseline:
        // depthBias 0.0001 NDC, normalBias 0.5 world).
        {
            const kDefaultShadowDistanceM = 50; // when no --unity-project gives m_ShadowDistance
            const kShadowSplitLambda = 0.45; // closest single-lambda fit to a demo scene's explicit splits
            const kShadowDepthBias = 0.0001; // engine NDC receiver bias
            const kShadowNormalBias = 0.5;   // engine world-space normal offset
            const rpShadowDist = (ctx.projectPipeline && ctx.projectPipeline.rpFacts
                && typeof ctx.projectPipeline.rpFacts.shadowDistance === 'number')
                ? ctx.projectPipeline.rpFacts.shadowDistance : null;
            const maxShadowDistance = (rpShadowDist && rpShadowDist > 0) ? rpShadowDist : kDefaultShadowDistanceM;
            out.push(`ShadowSettingsEffect.enabled = true`);
            out.push(`ShadowSettingsEffect.maxShadowDistance = ${fmtF(maxShadowDistance)}`);
            out.push(`ShadowSettingsEffect.splitLambda = ${fmtF(kShadowSplitLambda)}`);
            out.push(`ShadowSettingsEffect.depthBias = ${fmtF(kShadowDepthBias)}`);
            out.push(`ShadowSettingsEffect.normalBias = ${fmtF(kShadowNormalBias)}`);
        }
        out.push('');
        emitted.entities += 2;
        emitted.environment = true;
    }

    // Faithful Unity skybox: RenderSettings.m_SkyboxMaterial (builtin
    // Skybox/Cubemap) -> equirect HDRI on Components::Skybox. A valid Skybox
    // takes priority over SkyEnvironment in SkyEnvironmentSystem and drives
    // dome + IBL; the SkyEnvironment entity above stays as the sun link and
    // the fail-visible fallback (HDRI missing/unimported -> procedural sky,
    // never a black dome). Ambient remains the AmbientLight trilight floor:
    // Unity ambientMode 1 means the skybox did not feed ambient GI there
    // either, and the starfield's own IBL contribution is ~0 — consistent.
    // Emitted OUTSIDE the sun guard: a sunless scene still gets its sky.
    const skyboxRef = resolveSceneSkybox(ctx);
    if (skyboxRef) {
        out.push(`[entity id="e_${++idCounter}"]`);
        out.push(`Name.value = "Skybox (Unity)"`);
        out.push(`Transform.position = (0, 0, 0)`);
        out.push(`Transform.rotation = (0, 0, 0, 1)`);
        out.push(`Transform.scale = (1, 1, 1)`);
        out.push(`Skybox.Enabled = true`);
        out.push(`Skybox.HDRIIntensity = 1`); // Unity tint*colorspace*exposure baked into the .hdr
        out.push(`Skybox.IblIntensity = 1`);
        out.push(`Skybox.IblLowerHemisphereDarkness = 0`);
        out.push(`Skybox.RotationDegrees = ${fmtF(skyboxRef.rotationDegrees)}`);
        out.push(`Skybox.HDRI = [path="${skyboxRef.relPath}" guid="${skyboxRef.guid}"]`);
        out.push('');
        emitted.entities += 1;
        emitted.skybox = skyboxRef;
    }
    return { text: out.join('\n') + '\n', emitted };
}

// The names from the root of the scene down to the object.
function objectPath(st, nid) {
    const names = [];
    for (let cur = nid; cur; cur = st.nodes.get(cur).father) names.unshift(st.nodes.get(cur).name || 'Unnamed');
    return names.join('/');
}

function meshAssetOrLeaveOut(ctx, source, where, id) {
    const entry = ctx.pkg.get(source.guid);
    return convertOrLeaveOut(ctx, `${source.guid}/${source.fileID}`, 'mesh.leftOut', where, () => {
        let ref = null;
        try { ref = resolveMeshAsset(ctx, source); }
        catch (err) { throw new Error(`${entry.assetPath}: ${reasonOf(err)}`); }
        // Without a project folder no model is copied, and the count of unresolved meshes says it.
        if (!ref && !entry) throw new Error(`the package does not have the mesh asset ${source.guid}`);
        if (!ref && ctx.modelSeedDir) throw new Error(`${entry.assetPath}: the path of the model is not valid`);
        return ref;
    }, id);
}

// The import of the engine puts the levels "<name>_LOD<n>" of a mesh into one mesh "<name>". Where it leaves them apart,
// it finds level 0 by this name too.
function withoutLevel(meshes, meshName) {
    const [, name, level] = /^(.+)_lod(\d+)$/i.exec(meshName) ?? [];
    if (!name) return meshName;
    const has = (other) => meshes.some(mesh => mesh.meshName.toLowerCase() === other.toLowerCase());
    return (Number(level) === 0 ? !has(name) : has(name) || has(`${name}_LOD0`)) ? name : meshName;
}

// The name that the engine gives to the mesh of a reference. An older model lists the ids of its meshes in its import
// settings; the id of a newer one is a hash of the name of its node. The name of the object decides only when the id
// names no mesh of the model.
function modelMeshName(ctx, source, objectName) {
    const entry = ctx.pkg.get(source.guid);
    const scan = entry && /\.fbx$/i.test(entry.assetPath) ? scanFbxMeshNodes(entry) : null;
    if (!source.fileID) return sanitizeName(withoutLevel(scan?.meshes ?? [], objectName)); // the converter took the name from the model
    if (!scan?.meshes.length) return sanitizeName(withoutLevel([], withoutNumber(objectName)));
    if (!scan.nodeNames) {
        scan.nodeNames = new Map(scan.meshes.map(mesh => [xxHash64(`Type:Mesh->${mesh.name}0`), mesh.name]));
        for (const { id, type, name } of readModelIds(entry).ids) if (type === '43') scan.nodeNames.set(id, name);
    }
    const { meshes } = scan, nodeName = scan.nodeNames.get(source.fileID), objectMesh = withoutNumber(objectName);
    let found = meshes.filter(mesh => mesh.name === nodeName);
    if (!found.length) found = meshes.length > 1 ? meshes.filter(mesh => mesh.name === objectMesh) : meshes;
    if (found.length === 1) return sanitizeName(withoutLevel(meshes, found[0].meshName));
    throw new Error(`${entry.assetPath}: ${found.length ? `${found.length} meshes have the name ${found[0].name}` : `the model has no mesh with the id ${source.fileID}`}`);
}

function fbxStem(ctx, unityGuid) {
    const e = ctx.pkg.get(unityGuid);
    return e ? path.basename(e.assetPath, path.extname(e.assetPath)) : unityGuid;
}

const meshRefCache = new Map();
function resolveSerializedMesh(ctx, source, entry) {
    if (path.extname(entry.assetPath).toLowerCase() !== '.asset')
        throw new Error(`Unsupported MeshFilter asset (${source.fileID})`);
    if (!source.fileID) throw new Error(`Serialized Mesh reference has no fileID: ${source.guid}`);
    const cache = ctx.serializedMeshes ||= new Map();
    const key = `${source.guid}/${source.fileID}`;
    if (cache.has(key)) return cache.get(key);
    const mesh = readUnityMesh(readAsset(entry, 'utf8'), source.fileID);
    if (!ctx.modelSeedDir) throw new Error('Serialized Unity Mesh conversion requires --project');
    const relative = `SerializedMeshes/${source.guid}/${source.fileID}.glb`;
    const meshName = sanitizeName(mesh.rootMeshName) || 'UnityMesh';
    const dest = path.join(ctx.modelSeedDir, relative), data = encodeGlb({ ...mesh, name: meshName });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!fs.existsSync(dest) || !fs.readFileSync(dest).equals(data)) writeFile(dest, data);
    if (mesh.repairedTangentVertices.length)
        warn(`${entry.assetPath}: repaired undefined tangents at vertices ${mesh.repairedTangentVertices.join(', ')}`, ctx.verbose);
    recordOutput(ctx, dest, 'model');
    const ref = { guid: '', path: `${kModelSeedRel}/${relative}`, seeded: true,
        meshName, partCount: mesh.submeshCount };
    progressItem('models', ref.path);
    cache.set(key, ref);
    return ref;
}

function resolveMeshAsset(ctx, source) {
    const unityFbxGuid = source.guid;
    const entry = ctx.pkg.get(unityFbxGuid);
    if (entry && path.extname(entry.assetPath).toLowerCase() !== '.fbx')
        return resolveSerializedMesh(ctx, source, entry);
    if (meshRefCache.has(unityFbxGuid)) return meshRefCache.get(unityFbxGuid);
    let ref = null;
    if (ctx.assetDb) {
        const stem = fbxStem(ctx, unityFbxGuid).toLowerCase();
        const candidates = ctx.assetDb.byStem.get(stem) || [];
        if (candidates.length > 0) {
            // Prefer shortest path on ambiguity (top-level import over copies).
            const best = [...candidates].sort((a, b) => a.path.length - b.path.length)[0];
            if (candidates.length > 1)
                warn(`ambiguous stem '${stem}': ${candidates.length} assetdb entries; using ${best.path}`, ctx.verbose);
            ref = { guid: best.guid, path: relativizeToProject(ctx, best.path) };
        }
    }
    if (!ref) ref = seedPackModel(ctx, unityFbxGuid);
    meshRefCache.set(unityFbxGuid, ref);
    return ref;
}

// Assetdb miss -> seed the mesh from the pack itself: extract the FBX bytes
// (already on disk under <guid>/asset) into Models_Unity/<pack-relative> in
// the staged output and reference it by PATH with an empty guid — SceneIO's
// cross-project recovery binds path-form refs once the file is registered
// after the editor's move pass, so there is no "import your models first"
// pre-step. Already-imported project models always win (the assetdb branch
// above), so re-imports never duplicate content. Returns null when the guid
// is not a pack FBX (the caller then reports UNRESOLVED).
function seedPackModel(ctx, unityFbxGuid) {
    if (!ctx.modelSeedDir) return null;
    const e = ctx.pkg.get(unityFbxGuid);
    if (!e || path.extname(e.assetPath).toLowerCase() !== '.fbx') return null;
    const packRel = e.assetPath.replace(/\\/g, '/').replace(/^assets\//i, '');
    if (packRel.split('/').some((seg) => seg === '' || seg === '..')) return null;
    const rel = `${kModelSeedRel}/${packRel}`;
    const dest = path.join(ctx.modelSeedDir, packRel);
    copyAsset(e, dest);
    recordOutput(ctx, dest, 'model');
    progressItem('models', rel);
    return { guid: '', path: rel, seeded: true };
}

function relativizeToProject(ctx, p) {
    const norm = p.replace(/\\/g, '/');
    if (!ctx.projectDir) return norm;
    const proj = ctx.projectDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    if (norm.toLowerCase().startsWith(proj.toLowerCase()))
        return norm.slice(proj.length);
    return norm;
}

// ----------------------------------------------------- materials -----------
// Unity .mat -> engine .material. The FBX-embedded materials carry DEAD source
// texture paths, so every FBX material renders textureless flat base-color;
// the REAL shipped textures + cutout/blend flags + tints + emission live in the
// .mat files. We parse them and emit engine StandardPBR .material assets that
// bind the already-imported project textures (resolved by filename stem, like
// meshes). Shader family is irrelevant to us — we read the m_SavedProperties
// (texture slots, colors, floats, keywords) and map onto standard_pbr.

const kMatOutRel = 'Materials_Unity';
const kTexCopyRel = 'Textures_Unity';
const kModelSeedRel = 'Models_Unity';
const kEmissionPaperwhiteNits = 203; // engine: 203 nits == scene-linear 1.0

// Deterministic GUID (8-4-4-4-12) from a seed string. The scene material ref
// resolves by PATH (SceneIO cross-project recovery derives the canonical guid
// from the authored path); this guid is only a stable, self-consistent hint.
function deterministicGuid(seed) {
    const prime = 1099511628211n, mask = (1n << 64n) - 1n;
    let a = 14695981039346656037n, b = 1099511628211n;
    for (let i = 0; i < seed.length; i++) {
        const c = BigInt(seed.charCodeAt(i));
        a = ((a ^ c) * prime) & mask;
        b = ((b ^ (c * 3n + 7n)) * prime) & mask;
    }
    const hex = a.toString(16).padStart(16, '0') + b.toString(16).padStart(16, '0');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const sanitizeFileName = (s) => (s || 'Material').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'Material';

// Parse the m_SavedProperties of a Unity material YAML into a plain struct.
function parseUnityMat(text) {
    if (!/m_SavedProperties:/.test(text)) return null;
    const info = { shaderGuid: null, keywords: new Set(), renderType: '', texSlots: new Set(), texEnvs: {}, texST: {}, floats: {}, colors: {} };
    const sh = text.match(/m_Shader:\s*\{fileID:\s*[-\d]+,\s*guid:\s*([0-9a-fA-F]{32})/);
    if (sh) info.shaderGuid = sh[1].toLowerCase();
    const kw = text.match(/m_ValidKeywords:\s*([\s\S]*?)\n\s*m_InvalidKeywords:/);
    if (kw) for (const m of kw[1].matchAll(/-\s*(\w+)/g)) info.keywords.add(m[1]);
    const rt = text.match(/RenderType:\s*(\w+)/);
    if (rt) info.renderType = rt[1];
    const texBlock = text.match(/m_TexEnvs:\s*([\s\S]*?)\n\s*m_Ints:/);
    if (texBlock) {
        const re = /-\s*(\w+):\s*\n\s*m_Texture:\s*\{fileID:\s*(\d+)(?:,\s*guid:\s*([0-9a-f]{32}))?/g;
        let m;
        while ((m = re.exec(texBlock[1]))) {
            info.texSlots.add(m[1]);
            if (m[3]) info.texEnvs[m[1]] = m[3];
        }
        // Per-slot UV transform (m_Scale/m_Offset), recorded whether or not the slot
        // binds a texture: URP Lit's shared _BaseMap ST transforms EVERY sample, so
        // it matters even when _BaseMap itself is empty. Identity slots are omitted.
        const stRe = /-\s*(\w+):\s*\n\s*m_Texture:\s*\{[^}]*\}\s*\n\s*m_Scale:\s*\{x:\s*([-0-9.eE]+),\s*y:\s*([-0-9.eE]+)\}\s*\n\s*m_Offset:\s*\{x:\s*([-0-9.eE]+),\s*y:\s*([-0-9.eE]+)\}/g;
        while ((m = stRe.exec(texBlock[1]))) {
            const sx = +m[2], sy = +m[3], ox = +m[4], oy = +m[5];
            if (sx !== 1 || sy !== 1 || ox !== 0 || oy !== 0) info.texST[m[1]] = [sx, sy, ox, oy];
        }
    }
    for (const m of text.matchAll(/-\s*(_\w+):\s*([-0-9.eE]+)\s*$/gm)) info.floats[m[1]] = parseFloat(m[2]);
    for (const m of text.matchAll(/-\s*(_\w+):\s*\{r:\s*([-0-9.eE]+),\s*g:\s*([-0-9.eE]+),\s*b:\s*([-0-9.eE]+),\s*a:\s*([-0-9.eE]+)\}/g))
        info.colors[m[1]] = [+m[2], +m[3], +m[4], +m[5]];
    return info;
}

// Locate the TextureCompiler CLI (PNG/TGA -> UASTC KTX2 encoder, built by the
// engine's BUILD_TOOLS). Search order: explicit --texc, GE_TEXC env var, then
// engine build trees under the current working directory (covers running the
// converter from an engine repo checkout).
function findTexc(explicit) {
    const candidates = [];
    if (explicit) candidates.push(explicit);
    if (process.env.GE_TEXC) candidates.push(process.env.GE_TEXC);
    for (const preset of ['vs2026-x64-local', 'vs2026-x64-local-unity', 'vs2022-x64-local']) {
        for (const config of ['DebugFast', 'Release', 'RelWithDebInfo', 'Debug']) {
            candidates.push(path.join(process.cwd(), 'build', preset, 'bin', config, 'Tools', 'TextureCompiler.exe'));
        }
    }
    for (const c of candidates) {
        try { if (fs.existsSync(c)) return c; } catch { /* keep probing */ }
    }
    return null;
}

// Encode `sourceAbs` to `<texCopyDir>/<destName>` with slot-appropriate flags.
// kind: 'color' (sRGB), 'linear' (masks/MR/AO), 'normal' (linear + per-mip
// renormalize). Returns true on success.
function encodeKtx2(ctx, sourceAbs, dest, kind) {
    const flags = kind === 'normal' ? ['--normal-map']
        : kind === 'linear' ? ['--linear']
        : ['--srgb'];
    const r = spawnSync(ctx.texc, [sourceAbs, dest, ...flags], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (r.status !== 0) {
        const err = (r.stderr ? r.stderr.toString() : '').trim().split('\n')[0] || `exit ${r.status}`;
        warn(`ktx2 encode failed for ${sourceAbs}: ${err}`, ctx.verbose);
        return false;
    }
    return true;
}

const texRefCache = new Map(); // -> { ref, lost }: lost is [path, reason] of a texture that could not be read
// `info` is the material that uses the texture: the report names it when the package does not have the texture.
function resolveTexture(ctx, info, unityTexGuid, texKind) {
    // No assetdb is NOT a bail-out: the copy-fallback below still stages the
    // pack's own image so a fresh project imports everything (mirrors mesh
    // seeding). Only the already-imported-project lookup needs the db.
    if (!unityTexGuid) return null;
    const kind = texKind || 'color';
    const cacheKey = ctx.texc ? `${unityTexGuid}|${kind}` : unityTexGuid;
    const guid = unityTexGuid.toLowerCase(), e = ctx.pkg.get(guid);
    if (!e)
        info.lostTextures.push([info.assetPath, BUILTIN_GUIDS.has(guid) ? 'the material uses a texture that is built into Unity' : `the package does not have its texture ${guid}`]);
    if (texRefCache.has(cacheKey)) {
        const { ref, lost } = texRefCache.get(cacheKey);
        if (lost) info.lostTextures.push(lost);
        return ref;
    }
    let ref = null, lost = null;
    if (e) {
        const stem = path.basename(e.assetPath, path.extname(e.assetPath)).toLowerCase();
        let candidates = (ctx.assetDb && ctx.assetDb.texByStem.get(stem)) || [];
        if (candidates.length === 0 && ctx.assetDb)
            candidates = ctx.assetDb.texByNormStem.get(stem.replace(/[^a-z0-9]/g, '')) || [];

        let best = null;
        if (candidates.length > 0) {
            best = [...candidates].sort((a, b) => a.path.length - b.path.length)[0];
            if (candidates.length > 1)
                warn(`ambiguous texture stem '${stem}': ${candidates.length} entries; using ${best.path}`, ctx.verbose);
        }

        // KTX2 mode: encode into Textures_Unity/ regardless of whether the
        // source is an already-imported project texture or a pack file. The
        // material then references the compressed, pre-mipped container; the
        // original stays untouched. Data slots get a `_linear`/`_normal`
        // suffix so one image bound as both color and data can't collide.
        if (ctx.texc && ctx.texCopyDir) {
            // assetdb texture paths are relative to the project's assets root
            // (e.g. "textures/walls/stucco_brown_01.png"); probe both anchors.
            const projectAbs = (p) => {
                if (path.isAbsolute(p)) return p;
                const underAssets = path.join(ctx.projectDir, 'assets', p);
                return fs.existsSync(underAssets) ? underAssets : path.join(ctx.projectDir, p);
            };
            const sourceAbs = best ? projectAbs(best.path) : path.join(e.dir, 'asset');
            const baseStem = path.basename(e.assetPath, path.extname(e.assetPath));
            const destName = (kind === 'color' ? baseStem : `${baseStem}_${kind}`) + '.ktx2';
            const rel = kTexCopyRel + '/' + destName;
            const dest = path.join(ctx.texCopyDir, destName);
            let ok = fs.existsSync(dest);
            if (!ok) {
                try { ok = encodeKtx2(ctx, sourceAbs, dest, kind); }
                catch (err) { warn(`ktx2 encode threw for ${sourceAbs}: ${err.message}`, ctx.verbose); }
            }
            if (ok) {
                ref = { guid: deterministicGuid(rel), path: rel };
                ctx.matStats.texEncoded++;
                recordOutput(ctx, dest, 'texture');
                progressItem('textures', rel);
                texRefCache.set(cacheKey, { ref, lost });
                return ref;
            }
            // Encode failed (unsupported source format etc.) — fall through to
            // the PNG reference/copy behavior below.
        }

        if (best) {
            ref = { guid: best.guid, path: relativizeToProject(ctx, best.path) };
            ctx.matStats.texResolved++;
        } else if (ctx.texCopyDir) {
            // Genuinely not imported into the project (the pack ships more textures
            // than were imported — normal/emissive maps, alt swatches). Copy the
            // pack's source image in so the editor imports it; reference by PATH so
            // TextureService re-derives the guid from the path once scanned.
            const destName = path.basename(e.assetPath);
            const rel = kTexCopyRel + '/' + destName;
            const dest = path.join(ctx.texCopyDir, destName);
            try {
                copyAsset(e, dest);
                ref = { guid: deterministicGuid(rel), path: rel };
                ctx.matStats.texCopied++;
                recordOutput(ctx, dest, 'texture');
                progressItem('textures', rel);
            } catch (err) {
                lost = [e.assetPath, reasonOf(err)];
                info.lostTextures.push(lost);
                ctx.matStats.texUnresolved++;
            }
        } else {
            warn(`unresolved texture: ${e.assetPath} (stem '${stem}')`, ctx.verbose);
            ctx.matStats.texUnresolved++;
        }
    } else {
        ctx.matStats.texUnresolved++;
    }
    texRefCache.set(cacheKey, { ref, lost });
    return ref;
}

// First candidate texEnv slot (Synty custom names + URP fallbacks) that resolves.
function pickTexture(ctx, info, candidates, texKind) {
    for (const key of candidates) {
        const g = info.texEnvs[key];
        if (!g) continue;
        const ref = resolveTexture(ctx, info, g, texKind);
        if (ref) return ref;
    }
    return null;
}

const round7 = (v) => Math.round(v * 1e7) / 1e7;

// Shader-GUID (8-char prefix) -> dispatch classification. Nearly every material
// in the packs is a Synty custom ShaderGraph shader; stock URP/Lit appears too
// (a demo scene ships lambert24.mat on it) and any generic URP project leans on
// it. The workhorse Synty families are functionally URP-Lit PBR surfaces and map
// faithfully to standard_pbr; the FX, particle, and sky families have no surface
// of their own yet, so they get a flat standard_pbr map and a `note`, and the
// per-scene report is honest about the gap. `unmappable`
// families have no OpenPBR analogue at all (auto-generated ShaderGraph node
// properties): they are detected and left at the FBX default instead of
// emitting a garbage material. `urpLit` marks Unity's hand-written URP standard
// shader: buildMaterialDoc maps its property set deliberately (keyword-gated
// emission, shared _BaseMap ST tiling) and honest-drops what the schema cannot
// express (smoothness-in-alpha metallic maps, detail/parallax layers) instead
// of binding them to wrong channels.
const kShaderDispatch = {
    // Stock URP Lit.shader (933532a4fcc9baf4fa0491de14d08ed7 in every URP
    // install). aoMap carries over but is sampled from .r where URP reads .g —
    // identical for grayscale AO maps, wrong for channel-packed ones.
    '933532a4': { name: 'URP_Lit',                surface: 'standard_pbr', urpLit: true,
                  note: 'stock URP Lit; aoMap read .r vs URP .g (grayscale AO identical)' },
    '0730dae3': { name: 'Generic_Basic',          surface: 'standard_pbr' },
    'baa0a858': { name: 'Generic_Decals',         surface: 'standard_pbr' },
    '3b44a38e': { name: 'Generic_Standard',       surface: 'standard_pbr', note: 'character hair/skin masks dropped' },
    'd79125f9': { name: 'Generic_Basic_Specular', surface: 'standard_pbr', note: 'Bronze/Gold — the only real metals' },
    '19e269a3': { name: 'PolygonShader',          surface: 'triplanar_pbr', note: 'world-space 3-axis projection; snow/emission/overlay deferred' },
    '0736e099': { name: 'Generic_ParticlesUnlit', surface: 'standard_pbr', note: 'unlit deferred' },
    'dfec08fb': { name: 'Generic_ParticlesLit',   surface: 'standard_pbr', note: 'unlit deferred' },
    '00000000': { name: 'Builtin_FX',             surface: 'standard_pbr', note: 'unlit deferred' },
    '88fd8f21': { name: 'Waterfall',              surface: 'water_stylized', note: 'FLOW: panned Color_Mask + Normals ripple + fresnel rim' },
    '87c14512': { name: 'Waterfall_Top_FX',       surface: 'waterfall_fx', note: 'FALLS: panned churn ribbons through the emission lobe (premultiplied blend)' },
    'de1d8687': { name: 'SkyDome',                surface: 'standard_pbr', note: 'engine owns sky — degraded' },
    // hideMesh: the engine's SkyEnvironment already renders a physical moon and
    // night sky, so Unity's hand-placed sky-FX billboards must not ALSO render —
    // a degraded standard_pbr moon card is a giant flat white slab in the sky.
    // The material is still generated and bound (inspectable provenance); only
    // the renderer is disabled. FogDome/SkyDome stays: it is translucent and
    // carries the authored night haze mood (longFade is for denser surfaces).
    'e8644287': { name: 'Moon',                   surface: 'standard_pbr', note: 'engine owns sky — hidden', hideMesh: true },
    '3d532bc2': { name: 'Skybox_Generic',         surface: 'standard_pbr', note: 'engine owns sky — degraded' },
    // Aurora is unmappable (no material emitted), and its curtain meshes render
    // as opaque slabs under the FBX-default material — hide those renderers too.
    '6b091954': { name: 'Aurora',                 surface: 'unmappable',   reason: 'ShaderGraph FX — no OpenPBR analogue', hideMesh: true },
};

// A ShaderGraph shader whose properties are auto-generated node handles
// (_SampleTexture2D_<hash>, or any name carrying a 16+ hex-digit run) cannot be
// scraped into a faithful PBR material — the old converter grabbed such a node's
// internal _Color as if it were the base tint (Aurora shipped baseColor
// [0.227,1,0] opacity 0). Detected here as a fallback safety-net for unknown
// shader GUIDs not in kShaderDispatch.
const kAutoNamedProp = /_SampleTexture2D|_[0-9a-fA-F]{16,}/;
function hasAutoNamedProps(info) {
    for (const k of Object.keys(info.texEnvs)) if (kAutoNamedProp.test(k)) return true;
    for (const k of Object.keys(info.colors)) if (kAutoNamedProp.test(k)) return true;
    for (const k of Object.keys(info.floats)) if (kAutoNamedProp.test(k)) return true;
    return false;
}
function hasRecognizableSlot(info) {
    const t = info.texEnvs;
    return info.colors._BaseColor !== undefined || info.colors._Color !== undefined
        || t._Albedo_Map !== undefined || t._Base_Map !== undefined || t._BaseMap !== undefined
        || t._MainTex !== undefined || info.floats._Metallic !== undefined
        || info.floats._Smoothness !== undefined;
}

// PolygonShader's _Enable_Triplanar_* toggles are ShaderGraph BooleanShaderProperties
// that ALL default OFF in the pack source: PolygonShader.shadergraph (shader GUID
// 19e269a311c45cd4482cf0ac0e694503) serializes m_Value:false for
// _Enable_Triplanar_Texture, _Enable_Triplanar_Normals and _Enable_Triplanar_Emission.
// A .mat that omits the float therefore renders with the toggle DISABLED in Unity, so
// the absent-value fallback here must be 0 - encoded explicitly rather than relying on
// `undefined !== 1` so a future default-on toggle gets a deliberate entry, not a
// silent misroute to flat standard_pbr.
const kTriplanarToggleDefaults = {
    _Enable_Triplanar_Texture: 0,
    _Enable_Triplanar_Normals: 0,
};
function triplanarToggleOn(floats, name) {
    const v = floats[name] !== undefined ? floats[name] : kTriplanarToggleDefaults[name];
    return v === 1;
}

// True for a water shader with a color for shallow and one for deep water, whatever its guid is. A shader for a clear
// solid has the two colors too, but not the opacity of the water.
const isWaterShader = (info) => !!(info.colors._Shallow_Color && info.colors._Deep_Color) && info.floats._Base_Opacity !== undefined;

// { family, mappable, note?, reason? }. Known GUIDs win; an unknown GUID whose
// props are all auto-named node handles with nothing recognizable falls back.
function classifyMaterial(info, name) {
    const disp = kShaderDispatch[(info.shaderGuid || '').slice(0, 8)];
    if (disp) {
        if (disp.surface === 'unmappable')
            return { family: disp.name, mappable: false, reason: disp.reason, hideMesh: !!disp.hideMesh };
        // Generic_Basic is a shared super-shader (statues, window glass AND still water
        // bodies all parameterize it — ground truth from the source project). A water
        // body authored on it carries no FLOW-graph GUID (88fd8f21), so it would fall to
        // the flat standard_pbr map and read as a near-black opaque slab (a demo scene's
        // Water_01 lowland plane: sRGB baseColor ~0.09 -> near-black, no emission) while
        // its WaterFlow_01 siblings glow. Route Generic_Basic water bodies to the same
        // stylized-water surface by material name. Verified corpus-safe: Water_01 is the
        // ONLY Generic_Basic material named "water*" in the two sampled packs (the
        // Glass_* family that shares this GUID never carries a water name).
        if (disp.name === 'Generic_Basic' && /^water/i.test(name || ''))
            return { family: disp.name, mappable: true, surface: 'water_stylized',
                     note: 'Generic_Basic water body -> stylized water' };
        // PolygonShader is a super-shader with a triplanar toggle. Only route to the
        // triplanar front-end when it is actually enabled — otherwise the material uses the
        // regular UV base-map path (e.g. Waterflow_01: _Enable_Triplanar_Texture=0, a water
        // scroll with no triplanar textures) and must fall to the flat standard_pbr map, not
        // render as an empty grey triplanar. Absent toggles resolve to the shader's own
        // defaults (all OFF — see kTriplanarToggleDefaults for the source citation).
        if (disp.surface === 'triplanar_pbr'
            && !triplanarToggleOn(info.floats, '_Enable_Triplanar_Texture')
            && !triplanarToggleOn(info.floats, '_Enable_Triplanar_Normals'))
            return { family: disp.name, mappable: true, surface: 'standard_pbr',
                     note: 'triplanar disabled -> flat base-map map' };
        return { family: disp.name, mappable: true, surface: disp.surface, note: disp.note,
                 hideMesh: !!disp.hideMesh, urpLit: !!disp.urpLit };
    }
    // A foliage shader that keeps leaf and wood apart has a texture for each, whatever its own guid is.
    if (info.texSlots.has('_Leaf_Texture') && info.texSlots.has('_Trunk_Texture'))
        return { family: 'Foliage', mappable: true, surface: 'foliage', note: 'leaf and wood by vertex color; wind not converted' };
    if (isWaterShader(info))
        return { family: 'Water', mappable: true, surface: 'standard_pbr', note: 'one color, that of deep water' };
    const label = 'Unknown(' + (info.shaderGuid || 'null').slice(0, 8) + ')';
    if (hasAutoNamedProps(info) && !hasRecognizableSlot(info))
        return { family: label, mappable: false, reason: 'auto-named ShaderGraph properties' };
    return { family: label, mappable: true, surface: 'standard_pbr', note: 'unknown shader — blind standard_pbr map' };
}

// Unity's colour picker serialises an LDR swatch as sRGB-encoded floats (proof:
// Synty's {79,65,45}/255 tints round-trip exactly). Our uBaseColor uniform is a
// multiply applied in linear working space with no hardware sRGB decode, so an
// LDR tint must be linearised here or it reads too bright / desaturated against
// Unity. HDR tints (any RGB channel > 1 — e.g. Circle_Material_01=1.844, fire=8)
// are authored directly in linear working space and pass through UNCHANGED.
// Residual ambiguity (accepted, documented): a tint authored as a dim HDR value
// with all channels <= 1 is indistinguishable from an LDR swatch and will be
// linearised. Alpha is opacity (already linear) and is never gamma-mapped.
function srgbToLinear(c) {
    if (c <= 0) return 0;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function linearizeUnityTint(rgba) {
    if (rgba[0] > 1 || rgba[1] > 1 || rgba[2] > 1) return rgba; // HDR: passthrough
    return [srgbToLinear(rgba[0]), srgbToLinear(rgba[1]), srgbToLinear(rgba[2]), rgba[3]];
}

// A surface that fades out in front of other objects over a long distance is a veil. Without the fade it is a wall. Over
// a short distance (a glow, a flame) only a soft edge is lost. Returns the distance in meters when it is long, or 0.
// The `Soft_Distance` of a graph is 1 / meters; the stock particle shaders have a near and a far distance, and a keyword.
// A material keeps the values of its former shaders, so the values alone do not show a fade: without the keyword the
// stock ones do not count, and no value counts for the stock Lit shader, which has no fade.
const kLongFade = 5, kWallOpacity = 0.5;
function longFade(info, cls) {
    if (cls.urpLit) return 0;
    const f = info.floats, hasStockFade = info.keywords.has('_SOFTPARTICLES_ON') || info.keywords.has('_FADING_ON');
    let distance = 0;
    if (f._Enable_Soft_Particles !== undefined) distance = f._Enable_Soft_Particles === 1 && f._Soft_Distance > 0 ? 1 / f._Soft_Distance : 0;
    else if (f._SoftParticlesEnabled === 1 && hasStockFade) distance = (f._SoftParticlesFarFadeDistance ?? 0) - (f._SoftParticlesNearFadeDistance ?? 0);
    return distance > kLongFade ? Math.round(distance) : 0;
}

// Build an engine StandardPBR MaterialDocument from parsed Unity .mat props.
// Returns { doc, needsFidelity }: needsFidelity is false for a plain white
// opaque untextured material (no gain over the FBX default; skip to bound the
// blast radius). `cls` is the dispatch classification: its urpLit flag switches
// the URP-Lit-exact branches (keyword-gated emission, shared _BaseMap ST
// tiling, honest per-material drops for what the schema cannot express).
function buildMaterialDoc(ctx, info, materialName, cls) {
    const f = info.floats, c = info.colors, kw = info.keywords, rt = info.renderType;
    const urp = !!(cls && cls.urpLit);
    const dropUrp = (detail) => noteDropped('material', `URP/Lit ${materialName}: ${detail}`, ctx.verbose);
    const doc = {
        schemaVersion: 3,
        materialName,
        lightingModel: 'StandardPBR',
        surfaceShader: 'Surfaces/standard_pbr.glsl',
        // Synty FBX meshes carry baked LayerElementColor vertex colors (e.g. the
        // statue helmet/torso/base "spirit" gradient) that NO Synty shader graph
        // samples — Generic_Basic has no VertexColor node. Our standard_pbr surface
        // multiplies vertexColor into baseColor AND opacity, so mask it off to match
        // Unity (verified: no ': COLOR' semantic in the cached generated sources).
        ignoreVertexColor: true,
    };

    // A surface has one color. The deep one is that of most of a lake, and `_Color` is left from another shader.
    const isWater = cls?.family === 'Water';
    if (isWater) noteDropped('material', `Water ${materialName}: the color of deep water is converted; the color of shallow water, the foam and the waves are not`, ctx.verbose);
    const baseCol = isWater ? [...c._Deep_Color.slice(0, 3), f._Base_Opacity] : c._BaseColor || c._Color || [1, 1, 1, 1];
    // Explicit authoring wins. URP/ShaderGraph materials carry _Surface (0 = opaque,
    // 1 = transparent) and _AlphaClip; when either is present, the legacy Standard
    // float (_Mode) and the tint's alpha channel are stale corpus noise, not intent.
    // Witness: a demo scene's fade material authors _Surface:0 + _AlphaClip:1 with a
    // 0.07 tint alpha — URP CLIPS it invisible (0.07 < cutoff 0.5 discards every
    // fragment), while the old _Mode:3 / tint-alpha heuristics mis-routed it to Blend
    // (glowing statue-shaped aura columns over the statues). The legacy _Mode
    // branch stays for genuinely legacy built-in shaders (a demo pack's Fog_01:
    // no _Surface at all, _Mode:3). Tint alpha alone NEVER forces Blend.
    const hasUrpAuthoring = f._Surface !== undefined || f._AlphaClip !== undefined;
    const transparent = kw.has('_SURFACE_TYPE_TRANSPARENT') || kw.has('_ALPHABLEND_ON')
        || kw.has('_ALPHAPREMULTIPLY_ON') || kw.has('_BUILTIN_SURFACE_TYPE_TRANSPARENT')
        || f._Surface === 1 || rt === 'Transparent'
        || (!hasUrpAuthoring && f._Mode !== undefined && f._Mode >= 2 && !kw.has('_ALPHATEST_ON'));
    const cutout = kw.has('_ALPHATEST_ON') || kw.has('_BUILTIN_ALPHATEST_ON')
        || rt === 'TransparentCutout' || (f._AlphaClip === 1) || (f._Mode === 1);

    if (transparent) doc.alphaMode = 'Blend';
    else if (cutout) doc.alphaMode = 'Mask';
    else doc.alphaMode = 'Opaque';

    // URP _Blend (0 alpha / 1 premultiply / 2 additive / 3 multiply). Additive is
    // exactly representable as T1 blend state (no shader coupling). Premultiply and
    // multiply are NOT: URP folds them into the fragment shader (_ALPHAPREMULTIPLY_ON
    // premultiplies the diffuse base, _ALPHAMODULATE_ON modulates colour by alpha),
    // which stock standard_pbr does not do — those render as straight alpha and are
    // reported, never silently re-derived.
    if (urp && doc.alphaMode === 'Blend' && f._Blend !== undefined) {
        if (f._Blend === 2)
            doc.blend = { srcColor: 'SrcAlpha', dstColor: 'One', srcAlpha: 'One', dstAlpha: 'One' };
        else if (f._Blend === 1)
            dropUrp('_Blend premultiply approximated as straight alpha (standard_pbr does not premultiply the base)');
        else if (f._Blend === 3)
            dropUrp('_Blend multiply approximated as straight alpha (no alpha-modulate path)');
    }

    if (f._Cull === 0) doc.doubleSided = true;
    if (urp && f._Cull === 1) dropUrp('_Cull 1 (front-face culling) has no engine mapping');

    const props = {};
    const tint = linearizeUnityTint(baseCol);
    props.baseColor = [round7(tint[0]), round7(tint[1]), round7(tint[2]), round7(tint[3])];
    if (f._Metallic !== undefined) props.metallic = Math.max(0, Math.min(1, f._Metallic));
    // URP specular workflow (_WorkflowMode 0) drives F0 from _SpecColor/_SpecGlossMap
    // and hides the metallic slider (its serialized value is stale). No specular-color
    // lobe mapping exists — treat as dielectric and report.
    if (urp && f._WorkflowMode === 0) {
        props.metallic = 0;
        dropUrp('specular workflow (_WorkflowMode 0) has no mapping — treated as dielectric (metallic 0)');
    }
    const gloss = f._Smoothness !== undefined ? f._Smoothness
        : (f._Glossiness !== undefined ? f._Glossiness : undefined);
    if (gloss !== undefined) props.roughness = Math.max(0.04, Math.min(1, 1 - gloss));
    if (urp && f._SmoothnessTextureChannel === 1)
        dropUrp('smoothness from albedo alpha (_SmoothnessTextureChannel 1) not representable; scalar _Smoothness used');
    if (doc.alphaMode === 'Blend') props.opacity = round7(baseCol[3]);
    if (doc.alphaMode === 'Mask') {
        const cutoff = f._Cutoff !== undefined ? f._Cutoff
            : (f._Alpha_Clip_Threshold !== undefined ? f._Alpha_Clip_Threshold : 0.5);
        props.alphaCutoff = Math.max(0, Math.min(1, cutoff));
    }

    const textures = {};
    let hasTexture = false;
    const albedo = pickTexture(ctx, info, ['_Albedo_Map', '_Base_Map', '_BaseMap', '_MainTex', '_Color_Mask'], 'color');
    if (albedo) { textures.albedoMap = { guid: albedo.guid, path: albedo.path }; hasTexture = true; }
    const normal = pickTexture(ctx, info, ['_Normal_Map', '_Normals', '_BumpMap', '_NormalMap'], 'normal');
    if (normal) { textures.normalMap = { guid: normal.guid, path: normal.path }; hasTexture = true; }
    // URP metallic/spec-gloss maps pack R=metallic (or specular RGB) with smoothness
    // in ALPHA; the engine's metallicRoughnessMap is glTF G=roughness/B=metallic, so
    // binding one would shade from garbage channels. Drop the map (reported) and let
    // the scalar _Metallic/_Smoothness carry the material. Non-URP families keep the
    // bind: the Synty census has zero metallic-gloss map users, and an unknown shader
    // naming a slot _MetallicRoughnessMap is already declaring glTF layout.
    const mr = urp ? null
        : pickTexture(ctx, info, ['_MetallicGlossMap', '_SpecGlossMap', '_MetallicRoughnessMap'], 'linear');
    if (mr) { textures.metallicRoughnessMap = { guid: mr.guid, path: mr.path }; hasTexture = true; }
    if (urp && (info.texEnvs._MetallicGlossMap || info.texEnvs._SpecGlossMap))
        dropUrp('metallic/spec-gloss map dropped (URP packs smoothness in alpha — no glTF G/B channel equivalent); scalar _Metallic/_Smoothness used');
    const ao = pickTexture(ctx, info, ['_OcclusionMap', '_AO_Map'], 'linear');
    if (ao) { textures.aoMap = { guid: ao.guid, path: ao.path }; hasTexture = true; }
    if (urp) {
        if (normal && f._BumpScale !== undefined && f._BumpScale !== 1)
            dropUrp('_BumpScale != 1 dropped (no normal-strength lane; normal map applied at 1.0)');
        if (ao && f._OcclusionStrength !== undefined && f._OcclusionStrength !== 1)
            dropUrp('_OcclusionStrength != 1 dropped (aoMap applied at full strength)');
        if (info.texEnvs._DetailAlbedoMap || info.texEnvs._DetailNormalMap)
            dropUrp('detail layer dropped (_DetailAlbedoMap/_DetailNormalMap)');
        if (info.texEnvs._ParallaxMap)
            dropUrp('_ParallaxMap dropped (no height/parallax support)');
    }

    // Emission: engine emissive = (emissiveTex + tint) * (nits / 203). Synty's
    // emission is a masked map modulated by an (often HDR) emission color, so
    // with a map we drive it via the map + a luminance scalar (tint 0) and with
    // no map we use the color directly.
    //
    // The gate must honor the SHADER's own emission switch, not just slot
    // presence. Every emission-capable Synty shadergraph (Generic_Basic,
    // Generic_Standard, Generic_ParticlesLit) routes emission through a
    // `Branch(_Enable_Emission)` node, and the packs ship whole families with
    // a bound emission map and the branch OFF: the WindowGlass materials carry
    // a Moon/Stars starfield in _Emission_Map, and every demo atlas
    // material carries an *_Emissive atlas — all with _Enable_Emission: 0.
    // Translating those as live emission painted a 203-nit starfield onto
    // every window pane (a "blue haze"). When the float is absent,
    // fall back to the _EMISSION keyword when a map is bound, or an HDR
    // emission color with no map (Gen_FireFrames_01). Dispatched URP/Lit is
    // stricter and exact: URP gates ALL emission (map or colour-only) on the
    // _EMISSION keyword, and any keyword-on non-black colour emits — no HDR
    // threshold heuristic.
    const emCol = c._Emission_Color || c._EmissionColor;
    const emMap = pickTexture(ctx, info, ['_Emission_Map', '_EmissionMap'], 'color');
    const emMax = emCol ? Math.max(emCol[0], emCol[1], emCol[2]) : 0;
    let emissionEnabled = f._Enable_Emission !== undefined
        ? f._Enable_Emission === 1
        : (urp || emMap ? kw.has('_EMISSION') : true);
    // Every Synty graph MULTIPLIES the map by _Emission_Color, so a black
    // color zeroes a bound map even with the branch enabled (Generic_01_A).
    // The engine's additive (tex + tint) form can't express that product;
    // treat map-with-black-color as no emission.
    if (emMap && emMax < 0.004) emissionEnabled = false;
    let hasEmission = false;
    if (emissionEnabled && (emMap || emMax > (urp ? 0.004 : 1.01))) {
        const lum = kEmissionPaperwhiteNits * Math.max(1, emMax);
        if (emMap) {
            textures.emissiveMap = { guid: emMap.guid, path: emMap.path };
            props.emissive = [0, 0, 0];
            hasTexture = true;
        } else {
            const s = Math.max(1, emMax);
            props.emissive = [round7(emCol[0] / s), round7(emCol[1] / s), round7(emCol[2] / s)];
        }
        props.emissionLuminance = round7(lum);
        hasEmission = true;
    }

    // URP Lit transforms EVERY texture sample by the shared _BaseMap ST (_MainTex is
    // the pre-upgrade alias), so the one transform applies to all bound slots. The
    // engine's per-slot transforms operate on the FBX importer's flipped V axis
    // (TexCoords[1] = 1 - v): identity cancels via texture row order (see the water
    // scroll note), a general transform does not. Solving 1 - v' = sy*(1 - v) + oy
    // gives the engine V row {sy, 1 - sy - oy}; the map commutes with clamping
    // (1 - clamp01(x) = clamp01(1 - x)), so it is exact under wrap AND clamp.
    if (urp) {
        const st = info.texST._BaseMap || info.texST._MainTex;
        if (st) {
            const [sx, sy, ox, oy] = st;
            for (const t of Object.values(textures)) {
                t.tiling = [round7(sx), round7(sy)];
                t.offset = [round7(ox), round7(1 - sy - oy)];
            }
        }
    }

    doc.properties = props;
    if (Object.keys(textures).length > 0) doc.textures = textures;

    const baseColorNotWhite = props.baseColor.slice(0, 3).some(v => Math.abs(v - 1) > 0.01);
    const needsFidelity = hasTexture || hasEmission || doc.alphaMode !== 'Opaque' || baseColorNotWhite;
    return { doc, needsFidelity };
}

// Build an engine triplanar_pbr MaterialDocument from a Synty PolygonShader .mat. The
// custom shader becomes a texture-PROJECTION front-end feeding the UNCHANGED OpenPBR BRDF:
// 3-axis albedo + normal in the shared slots (interleaved albedo/normal so the triset-
// collapse fast path is slots 0-1), per-axis world tiling, one axis-blend sharpness, and
// per-axis float metallic/roughness. Snow cap, triplanar emission, and the height/parallax
// overlay are deferred (off in every sampled material). PolygonShader
// materials always carry textures/params, so needsFidelity is always true.
function buildTriplanarDoc(ctx, info, materialName) {
    const f = info.floats, c = info.colors;
    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    const doc = {
        schemaVersion: 3,
        materialName,
        lightingModel: 'StandardPBR',
        surfaceShader: 'Surfaces/triplanar_pbr.glsl',
        // No CONVERTED Synty top-level graph samples vertex color (VertexColorNode
        // exists only in SnowMask.shadersubgraph — referenced by nothing we convert —
        // and the particle graphs, which are not converted); triplanar_pbr multiplies it in.
        ignoreVertexColor: true,
    };

    // Rocks/dirt/cliffs/ground are opaque geometry; the corpus _AlphaClip=1 is a shader
    // default with no cutout intent (the triplanar albedo carries no mask). Force Opaque.
    doc.alphaMode = 'Opaque';
    if (f._Cull === 0) doc.doubleSided = true;

    // PolygonShader gates its triplanar albedo and normal sets with INDEPENDENT toggles
    // (either-on routes here — see classifyMaterial). A set whose toggle is off is not
    // sampled by Unity even when its _Triplanar_* slots carry stale assignments, so it
    // must not be sourced from them here either. Disabled normals fall to the flat
    // default (geometric normal) — the safe read of "triplanar normals off".
    const texturesOn = triplanarToggleOn(f, '_Enable_Triplanar_Texture');
    const normalsOn = triplanarToggleOn(f, '_Enable_Triplanar_Normals');

    // Per-axis albedo + normal texture guids, with graceful fallback when a slot is
    // unassigned (e.g. Bricks_Grey_01 leaves _Triplanar_Texture_Top empty -> use side).
    const albTop = texturesOn ? info.texEnvs._Triplanar_Texture_Top : undefined;
    const albSide = texturesOn ? info.texEnvs._Triplanar_Texture_Side : undefined;
    const albBottom = texturesOn ? info.texEnvs._Triplanar_Texture_Bottom : undefined;
    const nrmTop = normalsOn ? info.texEnvs._Triplanar_Normal_Texture_Top : undefined;
    const nrmSide = normalsOn ? info.texEnvs._Triplanar_Normal_Texture_Side : undefined;
    const nrmBottom = normalsOn ? info.texEnvs._Triplanar_Normal_Texture_Bottom : undefined;

    const aTop = albTop || albSide || albBottom;
    const aSide = albSide || albTop || albBottom;
    const aBottom = albBottom || albSide || albTop;
    const nTop = nrmTop || nrmSide || nrmBottom;
    const nSide = nrmSide || nrmTop || nrmBottom;
    const nBottom = nrmBottom || nrmSide || nrmTop;

    // Albedo and normal layering collapse INDEPENDENTLY (matching the shader's two flag
    // lanes, uParams23.w / uParams24.w). One shared flag was the slot-3 black-default
    // trap: per-axis-different albedo with a uniform (or absent) normal set forced the
    // shader onto the layered normal slots, and unbound slot 3 defaults to BLACK (enum
    // kEmissive), which decodes to a garbage tangent normal on the side projection.
    // Uniform/absent normals therefore stay collapsed on slot 1 (or its flat default)
    // regardless of what the albedo set does, and vice versa.
    const albedoLayered = !(aTop === aSide && aSide === aBottom);
    const normalLayered = !(nTop === nSide && nSide === nBottom);

    const textures = {};
    const bind = (name, unityGuid, texKind) => {
        const ref = unityGuid ? resolveTexture(ctx, info, unityGuid, texKind) : null;
        if (ref) textures[name] = { guid: ref.guid, path: ref.path };
    };
    bind('triplanarAlbedoTop', aTop, 'color');
    bind('triplanarNormalTop', nTop, 'normal');
    if (albedoLayered) {
        bind('triplanarAlbedoSide', aSide, 'color');
        bind('triplanarAlbedoBottom', aBottom, 'color');
    }
    if (normalLayered) {
        bind('triplanarNormalSide', nSide, 'normal');
        bind('triplanarNormalBottom', nBottom, 'normal');
    }

    // Albedo gap when routed here normals-only (_Enable_Triplanar_Texture=0) or when a
    // toggle-on material assigns no _Triplanar_Texture_* at all: Unity samples the
    // regular UV base map in that configuration, so fall back to it rather than leaving
    // slot 0 at its white default (an all-white rock). The engine front-end has no
    // separate UV path — the base map is world-projected like any collapsed triset —
    // which is the closest faithful read of a single uniform albedo.
    if (!textures.triplanarAlbedoTop) {
        const base = pickTexture(ctx, info, ['_Albedo_Map', '_Base_Map', '_BaseMap', '_MainTex'], 'color');
        if (base) textures.triplanarAlbedoTop = { guid: base.guid, path: base.path };
    }

    // Params. Tiling is world-space UV frequency; the global _Tiling is the side/base, with
    // per-axis _TilingTop/_TilingBottom overrides. When _Tiling is absent but the per-axis
    // pair is present (Bricks_Grey_01), fall the base back to _TilingTop so the side does not
    // read at a mismatched frequency; otherwise a neutral 1.0.
    const tiling = f._Tiling !== undefined ? f._Tiling
        : (f._TilingTop !== undefined ? f._TilingTop
        : (f._TilingBottom !== undefined ? f._TilingBottom : 1.0));
    const props = {
        triplanarTilingTop: round7(f._TilingTop !== undefined ? f._TilingTop : tiling),
        triplanarTilingSide: round7(tiling),
        triplanarTilingBottom: round7(f._TilingBottom !== undefined ? f._TilingBottom : tiling),
        triplanarBlendSharpness: round7(f._Triplanar_Fade !== undefined ? clamp01(f._Triplanar_Fade) : 0.5),
        triplanarLayered: albedoLayered ? 1 : 0,
        triplanarNormalLayered: normalLayered ? 1 : 0,
    };

    // Per-axis metallic (float; census: zero metallic-gloss map usage) w/ global _Metallic fallback.
    const metal = f._Metallic !== undefined ? f._Metallic : 0;
    props.triplanarMetallicTop = round7(clamp01(f._Top_Metallic !== undefined ? f._Top_Metallic : metal));
    props.triplanarMetallicSide = round7(clamp01(f._Side_Metallic !== undefined ? f._Side_Metallic : metal));
    props.triplanarMetallicBottom = round7(clamp01(f._Bottom_Metallic !== undefined ? f._Bottom_Metallic : metal));

    // Per-axis roughness = 1 - smoothness, clamped off the mirror singularity.
    const gloss = f._Smoothness !== undefined ? f._Smoothness : 0.5;
    const roughFrom = (s) => Math.max(0.04, Math.min(1, 1 - (s !== undefined ? s : gloss)));
    props.triplanarRoughnessTop = round7(roughFrom(f._Top_Smoothness));
    props.triplanarRoughnessSide = round7(roughFrom(f._Side_Smoothness));
    props.triplanarRoughnessBottom = round7(roughFrom(f._Bottom_Smoothness));

    // Base-colour tint (Synty _Color_Tint; white in the sampled corpus). LDR sRGB tints are
    // linearised, HDR passes through — same rule as the standard path. uBaseColor is a
    // multiply over the projected albedo, so white is an exact no-op.
    const tintCol = c._Color_Tint || c._BaseColor || c._Color;
    if (tintCol) {
        const tint = linearizeUnityTint(tintCol);
        props.baseColor = [round7(tint[0]), round7(tint[1]), round7(tint[2]), 1];
    }

    doc.properties = props;
    if (Object.keys(textures).length > 0) doc.textures = textures;
    return { doc, needsFidelity: true };
}

// Synty's SM_Prop_BirdBath prop authors its water-bowl submesh (a mesh node literally
// named "water") with Glass_06 — a window-glass material shared by the real window
// meshes of its demo scene — rather than a water material, so the bowls convert to shiny
// cyan glass instead of holding water. Remap ONLY that submesh to the pack's still-water
// body material (Water_01, now routed to the stylized-water surface). Gated on the exact
// glass guid AND the "water" node name so it can never touch an actual window: no window
// mesh node is named "water", and no other "water"-named node carries the glass material.
const kGlass06MatGuid    = 'b253cb5ee0fc4a047be47d7b7a1c42dc'; // Glass_06 (window glass)
const kWaterBodyMatGuid  = '6d24c2fc3a1139d4ab252fdaf2d031d2'; // Water_01 (still water body)
function remapPropWaterSubmesh(node, unityMatGuid) {
    if (unityMatGuid === kGlass06MatGuid && String(node.name || '').toLowerCase() === 'water')
        return kWaterBodyMatGuid;
    return unityMatGuid;
}

// Copy a PROJECT-side surface shader next to the generated materials so
// "surfaceShader": "<name>.glsl" resolves material-dir-local (ShaderComposer resolves the
// material's own directory first). The shaders are authored content, not engine built-ins — they
// land in the user's project where they can read and extend them. One source of truth: the
// copies bundled with this package under shaders/.
//
// Refresh policy (hash-compare, not copy-if-missing): a destination copy that
// matches a KNOWN shipped version (shaders/shipped-hashes.json — every version
// ever shipped, hashed over LF-normalized content) is pristine and safe to
// auto-overwrite with the current version; an unknown hash means the user
// edited their copy, which is warned about and never clobbered.
const kWaterShaderRel = 'water_stylized.glsl';
const kFallsShaderRel = 'waterfall_fx.glsl';
const kFoliageShaderRel = 'foliage.glsl';
const kShaderSrcDir = path.join(__dirname, '..', 'shaders');
const kShippedHashesFile = 'shipped-hashes.json';

const hashShaderText = (text) =>
    crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');

const shippedHashesCache = new Map(); // srcDir -> { rel: [sha256, ...] }
function loadShippedHashes(srcDir) {
    if (shippedHashesCache.has(srcDir)) return shippedHashesCache.get(srcDir);
    let manifest = {};
    try { manifest = JSON.parse(fs.readFileSync(path.join(srcDir, kShippedHashesFile), 'utf8')); }
    catch { /* no manifest -> nothing auto-refreshes, user copies stay safe */ }
    shippedHashesCache.set(srcDir, manifest);
    return manifest;
}

// Pure decision: what to do with an existing destination copy.
function classifySurfaceShaderDest(srcText, destText, shippedHashes) {
    if (destText === null) return 'copy';
    const destHash = hashShaderText(destText);
    if (destHash === hashShaderText(srcText)) return 'up-to-date';
    if (Array.isArray(shippedHashes) && shippedHashes.includes(destHash)) return 'refresh';
    return 'user-modified';
}

// Returns the action taken: 'copied' | 'up-to-date' | 'refreshed' |
// 'skipped-user-modified' | 'error' (undefined when memoized for this run).
function ensureSurfaceShaderCopied(ctx, rel) {
    if (!ctx.matOutDir) return;
    if (!ctx.copiedSurfaceShaders) ctx.copiedSurfaceShaders = new Set();
    if (ctx.copiedSurfaceShaders.has(rel)) return;
    ctx.copiedSurfaceShaders.add(rel);
    const srcDir = ctx.shaderSrcDir || kShaderSrcDir;
    const src = path.join(srcDir, rel);
    const dest = path.join(ctx.matOutDir, rel);
    try {
        const srcText = fs.readFileSync(src, 'utf8');
        const destText = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null;
        const action = classifySurfaceShaderDest(srcText, destText, loadShippedHashes(srcDir)[rel]);
        switch (action) {
        case 'copy':
            fs.copyFileSync(src, dest);
            recordOutput(ctx, dest, 'shader');
            return 'copied';
        case 'up-to-date':
            return 'up-to-date';
        case 'refresh':
            fs.copyFileSync(src, dest);
            recordOutput(ctx, dest, 'shader');
            console.error(`surface shader refreshed: ${dest} (pristine shipped version -> current)`);
            return 'refreshed';
        case 'user-modified':
            warn(`surface shader NOT refreshed (${dest}): existing copy differs from every shipped version — `
                + `treating as user-edited and keeping it. Delete the file to get the current version.`, ctx.verbose);
            return 'skipped-user-modified';
        }
    } catch (err) {
        if (fs.existsSync(src)) throw err;
        warn(`surface shader not copied (${src}): ${err.message} — the referencing .material will not resolve its surface`, ctx.verbose);
        return 'error';
    }
}

// Build a stylized-water MaterialDocument from a Synty Waterfall_Emissive .mat (GUID 88fd8f21).
// The custom Synty shader becomes a PROJECT-authored surface front-end (water_stylized.glsl) feeding
// the UNCHANGED OpenPBR BRDF. All water params ride the GENERIC user block (user0..user8) — no
// engine-side lane per property — proving a user can port this with the material APIs alone.
//
// Blend: authored OPAQUE (the shipped 88fd8f21 instances override the graph's transparent default to
// _Surface:0 / _ZWrite:1). The stale _Water_Color.a
// alpha is NOT used to force transparency; only an explicit _Surface==1 / transparent keyword does.
function buildWaterDoc(ctx, info, materialName) {
    ensureSurfaceShaderCopied(ctx, kWaterShaderRel);
    const f = info.floats, c = info.colors, kw = info.keywords;
    const doc = {
        schemaVersion: 3,
        materialName,
        lightingModel: 'StandardPBR',
        surfaceShader: kWaterShaderRel, // material-dir-local, project-side
        // Waterfall planes carry baked vertex colors the Synty FALLS/FLOW graphs
        // never sample; the water surface multiplies vertexColor in, so mask it off.
        ignoreVertexColor: true,
    };

    // Verdict-honoring blend: opaque unless the instance explicitly overrides to transparent.
    const transparent = f._Surface === 1 || kw.has('_SURFACE_TYPE_TRANSPARENT') || kw.has('_ALPHABLEND_ON');
    doc.alphaMode = transparent ? 'Blend' : 'Opaque';
    if (f._Cull === 0) doc.doubleSided = true;

    const waterCol = c._Water_Color || c._Color || c._BaseColor || [1, 1, 1, 1];
    const tint = linearizeUnityTint(waterCol);
    const metallic = f._Metallic !== undefined ? Math.max(0, Math.min(1, f._Metallic)) : 0.1;
    const gloss = f._Smoothness !== undefined ? f._Smoothness
        : (f._Glossiness !== undefined ? f._Glossiness : 0.7);
    const roughness = Math.max(0.04, Math.min(1, 1 - gloss));

    // Scroll: the Waterfall FLOW graph pans BOTH samples (Color_Mask + Normals)
    // with Speed = Vector2(0, 1) * _UVScroll_Speed — V-only, UV/sec (Synty's
    // Panner subgraph 155f6dcf is exactly Out = UV + Speed * Time; the 0.01
    // damping constant lives only in the FALLS graph 87c14512, not here). The
    // MAGNITUDE carries over 1:1, but the SIGN does not: the FBX importer's V
    // flip (TexCoords[1] = 1 - uv.y) mirrors the mesh's V axis, so the apparent
    // motion of a +V sample offset is inverted vs Unity — static appearance
    // cancels (texture row order), animated offsets do not. Emit -sp so the
    // flow reads the same as Unity. Verified in-engine per mesh family
    // (2026-07-18, timed-screenshot displacement): waterfall sheet
    // SM_Env_Water_Plane_Waterfall_02 pattern moves UP the falls with +sp,
    // DOWN with -sp; river plane SM_Env_Water_Plane_01 pattern moves upstream
    // with +sp, downstream (toward its falls lip) with -sp.
    const sp = f._UVScroll_Speed !== undefined ? f._UVScroll_Speed
        : (f._Scoll_Speed !== undefined ? f._Scoll_Speed : 0.5);
    const overlayPower = f._Water_Overlay_Power !== undefined ? f._Water_Overlay_Power : 0.3;
    // _Fresnel_Power in the graph is NOT an exponent: the FLOW Emission block is
    // Fresnel_Color * min(fresnelEffect, _Fresnel_Power) — the authored value
    // (0.01..0.012 across the corpus) is a CAP that bounds the rim to a subtle
    // ~2-nit sheen. The shader keeps a stylized pow-3 falloff for the rim's
    // shape (user3) and bounds it with the authored cap (user8).
    const kFresnelExponent = 3.0;
    const fresnelRimCap = f._Fresnel_Power !== undefined ? f._Fresnel_Power : 0.012;
    const fresnelCol = linearizeUnityTint(c._Fresnel_Color || c._FresnelColour || [1, 1, 1, 0]);
    // "Emission" (float, range 0..5) is the authored brightness of the luminous
    // Water_Color x Color_Mask overlay, and it carries over 1:1: user7 is a
    // scene-linear emission scale where 1.0 == 203 nits (GE_EMISSION_PAPERWHITE_NITS
    // in the surface shader) — the same paperwhite anchor buildMaterialDoc uses
    // for emissionLuminance. An earlier version damped this with an invented
    // `* 0.12` constant (no Unity counterpart) and the shader further gated the
    // term by (fresnel + overlay*power); together they left the night water an
    // order of magnitude darker than the Unity reference (near-black falls/river).
    const emissionStrength = Math.max(0, f._Emission !== undefined ? f._Emission : 1);

    doc.properties = {
        baseColor: [round7(tint[0]), round7(tint[1]), round7(tint[2]), round7(waterCol[3])],
        metallic: round7(metallic),
        roughness: round7(roughness),
        user0: 0,                                // scrollSpeedX (graph pans V only)
        user1: round7(-sp),                      // scrollSpeedY (negated: importer V flip inverts apparent motion; see note above)
        user2: round7(overlayPower),             // overlayPower
        user3: kFresnelExponent,                 // fresnelPower
        user4: round7(fresnelCol[0]),            // fresnelColor.r
        user5: round7(fresnelCol[1]),            // fresnelColor.g
        user6: round7(fresnelCol[2]),            // fresnelColor.b
        user7: round7(emissionStrength),         // emissionStrength (scene-linear; 1.0 == 203-nit paperwhite)
        user8: round7(fresnelRimCap),            // fresnelRimCap (authored _Fresnel_Power; bounds the rim like Unity's min())
    };

    const textures = {};
    // The graph routes both samples through Tiling And Offset with a CONSTANT (2,1)
    // tiling (an in-graph Vector2, not a .mat property). The surface shader derives
    // both UVs from the slot-0 transform, so author it on albedoMap.
    const albedo = pickTexture(ctx, info, ['_Color_Mask', '_Albedo_Map', '_Base_Map', '_BaseMap', '_MainTex'], 'color');
    if (albedo) textures.albedoMap = { guid: albedo.guid, path: albedo.path, tiling: [2, 1] };
    const normal = pickTexture(ctx, info, ['_Normals', '_Normal_Map', '_BumpMap', '_NormalMap'], 'normal');
    if (normal) textures.normalMap = { guid: normal.guid, path: normal.path };
    if (Object.keys(textures).length > 0) doc.textures = textures;

    return { doc, needsFidelity: true };
}

// Build the material of a foliage shader that keeps leaf and wood apart (foliage.glsl). A property that the material does
// not list has the default of the shader. The noise of the source has three octaves; the surface has the strongest one,
// with one cell for 8 / frequency meters.
function buildFoliageDoc(ctx, info, materialName) {
    ensureSurfaceShaderCopied(ctx, kFoliageShaderRel);
    const f = info.floats, c = info.colors;
    const number = (key, fallback) => f[key] ?? fallback;
    const isOn = (key, fallback = 0) => number(key, fallback) === 1;
    const unit = (value) => round7(Math.max(0, Math.min(1, value)));
    const color = (key, fallback = [1, 1, 1, 1]) => linearizeUnityTint(c[key] ?? fallback).slice(0, 3).map(round7);
    const white = [1, 1, 1];

    const hasNoise = isOn('_Use_Color_Noise', 1);
    const isLeafFlat = isOn('_Leaf_Flat_Color'), isTrunkFlat = isOn('_Trunk_Flat_Color_Switch');
    const leaf = hasNoise || isLeafFlat ? color('_Leaf_Base_Color') : white;
    const trunk = hasNoise || isTrunkFlat ? color('_Trunk_Base_Color') : white;
    const cells = (key, fallback) => round7(number(key, fallback) / 8);
    const props = {
        baseColor: [...leaf, 1],
        leafVariation: hasNoise ? color('_Leaf_Noise_Color') : leaf,
        leafWideVariation: hasNoise ? color('_Leaf_Noise_Large_Color') : leaf,
        leafTextured: !isLeafFlat,
        leafNormalStrength: 0,
        roughness: Math.max(0.04, unit(1 - number('_Leaf_Smoothness', 0.2))),
        metallic: unit(number('_Leaf_Metallic', 0)),
        trunkColor: trunk,
        trunkVariation: hasNoise || isTrunkFlat ? color('_Trunk_Noise_Color') : trunk,
        trunkTextured: !isTrunkFlat,
        trunkNormalStrength: 0,
        trunkRoughness: Math.max(0.04, unit(1 - number('_Trunk_Smoothness', 0.2))),
        trunkMetallic: unit(number('_Trunk_Metallic', 0)),
        fineCellsPerMeter: hasNoise || isTrunkFlat ? cells('_Color_Noise_Small_Freq', 0.78) : 0,
        wideCellsPerMeter: hasNoise ? cells('_Color_Noise_Large_Freq', 0.68) : 0,
        topColor: color('_Frosting_Color', [0.455, 0.604, 0.078, 1]),
        topAmount: isOn('_Enable_Frosting') ? round7(number('_Frosting_Falloff', 1.02)) : 0,
        topExponent: round7(number('_Frosting_Height', 0)),
        alphaCutoff: unit(number('_Alpha_Clip_Threshold', 0.5)),
    };

    const textures = {};
    // The V axis of the engine is 1 - V of the source.
    const bind = (slot, key, kind, tilingKey, offsetKey) => {
        const texture = pickTexture(ctx, info, [key], kind);
        if (!texture) return false;
        textures[slot] = { guid: texture.guid, path: texture.path };
        const [sx, sy] = c[tilingKey] ?? [1, 1], [ox, oy] = c[offsetKey] ?? [0, 0];
        if (sx !== 1 || sy !== 1 || ox !== 0 || oy !== 0)
            Object.assign(textures[slot], { tiling: [round7(sx), round7(sy)], offset: [round7(ox), round7(1 - sy - oy)] });
        return true;
    };
    bind('albedoMap', '_Leaf_Texture', 'color', '_Leaf_Tiling', '_Leaf_Offset');
    bind('trunkMap', '_Trunk_Texture', 'color', '_Trunk_Tiling', '_Trunk_Offset');
    if (isOn('_Enable_Leaf_Normal') && bind('normalMap', '_Leaf_Normal', 'normal', '_Leaf_Normal_Tiling', '_Leaf_Normal_Offset'))
        props.leafNormalStrength = round7(number('_Leaf_Normal_Strength', 0.5));
    if (isOn('_Enable_Trunk_Normal') && bind('trunkNormalMap', '_Trunk_Normal', 'normal', '_Trunk_Normal_Tiling', '_Trunk_Normal_Offset'))
        props.trunkNormalStrength = round7(number('_Trunk_Normal_Strength', 0.5));

    const drop = (detail) => noteDropped('material', `Foliage ${materialName}: ${detail}`, ctx.verbose);
    if (isOn('_Enable_Emission')) drop('the emission is not converted');
    if (info.texEnvs._Leaf_Ambient_Occlusion || info.texEnvs._Trunk_Ambient_Occlusion) drop('the ambient occlusion maps are not converted');

    const doc = { schemaVersion: 3, materialName, lightingModel: 'StandardPBR', surfaceShader: kFoliageShaderRel, alphaMode: 'Mask' };
    if (number('_Cull', 0) === 0) doc.doubleSided = true;
    doc.properties = props;
    if (Object.keys(textures).length) doc.textures = textures;
    return { doc, needsFidelity: true };
}

// Build a FALLS churn-FX MaterialDocument from a Synty Waterfall .mat (GUID 87c14512) — the
// white/cyan churn ribbons at the falls' lips (WaterFall_Top_FX).
// The graph is an emission-driven transparent FX surface (waterfall_fx.glsl carries the decoded
// node math); the previous routing degraded it to standard_pbr, which scraped stale legacy
// floats into an invisible material (green _Color tint, opacity 0, alphaMode Blend).
function buildFallsDoc(ctx, info, materialName) {
    ensureSurfaceShaderCopied(ctx, kFallsShaderRel);
    const f = info.floats, c = info.colors, kw = info.keywords;
    const doc = {
        schemaVersion: 3,
        materialName,
        lightingModel: 'StandardPBR',
        surfaceShader: kFallsShaderRel, // material-dir-local, project-side
        // The FX planes carry baked vertex colors the FALLS graph never samples.
        ignoreVertexColor: true,
    };

    const transparent = f._Surface === 1 || kw.has('_SURFACE_TYPE_TRANSPARENT') || kw.has('_ALPHABLEND_ON');
    doc.alphaMode = transparent ? 'Blend' : 'Opaque';
    if (transparent) {
        // Faithful blend: the .mat authors _ALPHAPREMULTIPLY_ON with SrcBlend One /
        // DstBlend OneMinusSrcAlpha (URP preserve-specular premultiply). The surface
        // premultiplies the diffuse base by alpha; emission rides un-premultiplied, so
        // thin-alpha churn still adds light over the falls.
        doc.blend = { srcColor: 'One', dstColor: 'OneMinusSrcAlpha',
                      srcAlpha: 'One', dstAlpha: 'OneMinusSrcAlpha' };
    }
    if (f._Cull === 0) doc.doubleSided = true;

    // Panner: offset = 0.01 * _Speed * t — the damping constant lives IN the graph (not in
    // the FLOW sibling), so the effective UV/sec speed is folded here. Sign: the FBX
    // importer's V flip inverts APPARENT V motion (see buildWaterDoc's note); U is
    // untouched. FALLS ships _Speed = (20, 0) — a pure U pan along the rim mesh.
    const kFallsPanDamping = 0.01;
    const speed = c._Speed || [0, 0, 0, 0];
    const waterCol = linearizeUnityTint(c._Water_Color || [1, 1, 1, 1]);
    // _Brightness carries 1:1 as a scene-linear emission scale (1.0 == 203-nit paperwhite),
    // the same anchor as the FLOW family's user7 / buildMaterialDoc's emissionLuminance.
    const brightness = Math.max(0, f._Brightness !== undefined ? f._Brightness : 1);

    // BaseColor/metallic/roughness are graph CONSTANTS (grey 0.5, 0, smoothness 0.5)
    // hardcoded in the surface — the .mat's _Metallic/_Smoothness/_Color floats are stale
    // legacy props the graph never reads (exactly what the old degraded routing scraped).
    doc.properties = {
        user0: round7(kFallsPanDamping * speed[0]),  // panSpeedU (effective UV/sec)
        user1: round7(-kFallsPanDamping * speed[1]), // panSpeedV (negated: importer V flip inverts apparent motion)
        user2: round7(brightness),                   // brightness (_Brightness; 1.0 == 203-nit paperwhite)
        user4: round7(waterCol[0]),                  // waterColor.r (_Water_Color, linearized)
        user5: round7(waterCol[1]),                  // waterColor.g
        user6: round7(waterCol[2]),                  // waterColor.b
    };

    // Three named slots: albedoMap is the engine well-known slot 0 (panned churn);
    // churnDetail/fadeMask are USER names declared by the surface's @texture tags — the
    // .material binds them by name and the composer's slot map does the rest.
    const textures = {};
    const t01 = resolveTexture(ctx, info, info.texEnvs._Texture_01, 'color');
    if (t01) textures.albedoMap = { guid: t01.guid, path: t01.path };
    const t02 = resolveTexture(ctx, info, info.texEnvs._Texture_02, 'color');
    if (t02) textures.churnDetail = { guid: t02.guid, path: t02.path };
    const t03 = resolveTexture(ctx, info, info.texEnvs._Texture_03, 'color');
    if (t03) textures.fadeMask = { guid: t03.guid, path: t03.path };
    if (Object.keys(textures).length > 0) doc.textures = textures;

    return { doc, needsFidelity: true };
}

// Per-Synty-shader-family tally for the honest material report.
function famStat(ctx, family) {
    let s = ctx.matStats.byFamily.get(family);
    if (!s) { s = { generated: 0, plain: 0, fallback: 0, note: '' }; ctx.matStats.byFamily.set(family, s); }
    return s;
}

function readMaterial(ctx, guid) {
    const e = ctx.pkg.get(guid);
    if (!e) throw new Error(`the package does not have the material ${guid}`);
    if (path.extname(e.assetPath).toLowerCase() !== '.mat') throw new Error('the file is no material');
    const info = parseUnityMat(readAsset(e, 'utf8'));
    if (!info) throw new Error('the file holds no material');
    return Object.assign(info, { assetPath: e.assetPath, lostTextures: [] });
}

// Generate (once) the .material for a Unity material guid; return { path, guid }
// for the scene ref, or null if it needs no override (plain) or is a builtin one.
// Throws the reason when the material cannot be read.
function resolveMaterial(ctx, unityMatGuid) {
    if (!ctx.matOutDir) return null;
    if (!ctx.materialCache.has(unityMatGuid)) ctx.materialCache.set(unityMatGuid, buildMaterial(ctx, unityMatGuid));
    const { ref, lostTextures } = ctx.materialCache.get(unityMatGuid);
    // Each scene of a run has a report of its own.
    for (const [where, reason] of lostTextures) noteLeftOut('texture.leftOut', where, reason);
    return ref;
}

// Returns { ref, lostTextures }: lostTextures has [path, reason] of each texture that is missing.
function buildMaterial(ctx, unityMatGuid) {
    let result = null, info = null;
    try { if (!BUILTIN_GUIDS.has(unityMatGuid)) info = readMaterial(ctx, unityMatGuid); }
    finally { if (!info) ctx.matStats.unresolvedMat++; }
    if (info) {
        const name = path.basename(ctx.pkg.get(unityMatGuid).assetPath, '.mat');
        const cls = classifyMaterial(info, name);
        const fam = famStat(ctx, cls.family);
        if (cls.note) fam.note = cls.note;
        if (cls.hideMesh) ctx.matHide.set(unityMatGuid, null);
        if (!cls.mappable) {
            // No OpenPBR analogue: leave the renderer at its FBX default rather
            // than emit a scraped-garbage material (Aurora used to ship a fully
            // transparent green tint). Recorded for the per-scene audit report.
            fam.fallback++;
            ctx.matStats.fallbackUnmappable++;
            ctx.matStats.fallbackList.push({ name, shader: info.shaderGuid || 'null', reason: cls.reason });
        } else {
            const { doc, needsFidelity } = cls.surface === 'triplanar_pbr'
                ? buildTriplanarDoc(ctx, info, name)
                : cls.surface === 'water_stylized'
                ? buildWaterDoc(ctx, info, name)
                : cls.surface === 'waterfall_fx'
                ? buildFallsDoc(ctx, info, name)
                : cls.surface === 'foliage'
                ? buildFoliageDoc(ctx, info, name)
                : buildMaterialDoc(ctx, info, name, cls);
            const lostFade = doc.alphaMode === 'Blend' && doc.properties.opacity > kWallOpacity ? longFade(info, cls) : 0;
            if (lostFade)
                ctx.matHide.set(unityMatGuid, `${ctx.pkg.get(unityMatGuid).assetPath}: the surface fades over ${lostFade} m in front of other objects. The converter cannot write this fade, and without it the surface is a wall, so its renderer is off`);
            if (needsFidelity) {
                const base = sanitizeFileName(name) + '__' + unityMatGuid.slice(0, 8);
                const rel = kMatOutRel + '/' + base + '.material';
                const matAbs = path.join(ctx.matOutDir, base + '.material');
                writeFile(matAbs, JSON.stringify(doc, null, 2) + '\n');
                recordOutput(ctx, matAbs, 'material');
                result = { path: rel, guid: deterministicGuid(rel) };
                ctx.matStats.generated++;
                fam.generated++;
            } else {
                ctx.matStats.skippedPlain++;
                fam.plain++;
            }
        }
    }
    return { ref: result, lostTextures: info?.lostTextures ?? [] };
}

// ------------------------------------------------------ inventory mode -----
// --list-scenes <bundle>: parse the bundle (extracted dir or raw
// .unitypackage), emit ONE JSON document on stdout — scene list + asset
// counts by type — and exit without converting. This is what populates the
// editor modal's scene multi-select, so it must stay fast: pathname entries
// only, no YAML parse, no asset payload reads (raw packs are indexed from the
// tar walk without extraction).
const kAssetClasses = [
    ['scene', new Set(['.unity'])],
    ['prefab', new Set(['.prefab'])],
    ['model', new Set(['.fbx', '.obj', '.gltf', '.glb', '.dae'])],
    ['texture', new Set(['.png', '.jpg', '.jpeg', '.tga', '.tif', '.tiff', '.psd', '.exr', '.hdr', '.dds', '.bmp'])],
    ['material', new Set(['.mat'])],
    ['shader', new Set(['.shader', '.shadergraph', '.hlsl', '.cginc', '.compute'])],
    ['audio', new Set(['.wav', '.mp3', '.ogg', '.aif', '.aiff'])],
    ['animation', new Set(['.anim', '.controller', '.playable'])],
];
function classifyAssetPath(assetPath) {
    const ext = path.extname(assetPath).toLowerCase();
    if (!ext) return 'folder';
    for (const [cls, exts] of kAssetClasses) if (exts.has(ext)) return cls;
    return 'other';
}
function listScenesMain(bundle) {
    let entries, bundleKind;
    if (unitypackage.isUnityPackageFile(bundle)) {
        bundleKind = 'unitypackage';
        entries = unitypackage.indexUnityPackage(bundle);
    } else {
        bundleKind = 'extracted-dir';
        entries = buildPackageIndex(bundle);
    }
    const scenes = [];
    const assetCounts = {};
    for (const [guid, e] of entries) {
        const cls = classifyAssetPath(e.assetPath);
        assetCounts[cls] = (assetCounts[cls] || 0) + 1;
        if (cls === 'scene')
            scenes.push({ name: path.basename(e.assetPath, path.extname(e.assetPath)), path: e.assetPath, guid });
    }
    scenes.sort((a, b) => a.path.localeCompare(b.path));
    console.log(JSON.stringify({
        bundle: path.resolve(bundle), bundleKind, scenes, assetCounts, totalAssets: entries.size,
    }));
}

// ---------------------------------------------------------------- main -----
// Locate a scene by guid or path suffix (case-insensitive, / or \ separators).
function resolveSceneRef(ctx, ref) {
    const wanted = ref.toLowerCase().replace(/\\/g, '/');
    if (ctx.pkg.has(wanted)) return wanted;
    for (const [g, e] of ctx.pkg) {
        const p = e.assetPath.toLowerCase();
        if (p.endsWith('.unity') && p.endsWith(wanted)) return g;
    }
    fail(`scene '${ref}' not found in package`);
}

// Multi-scene runs convert each scene exactly as a standalone invocation would
// (byte-identical output): per-scene module state and the structure cache are
// reset so ids and captured RenderSettings start fresh. What deliberately
// SURVIVES across scenes is the shared-asset layer — materialCache/matStats,
// texRefCache, matHide, the written Materials_Unity/Textures_Unity files — so
// a subset of scenes always maps shared assets once and consistently.
function resetPerSceneState(ctx) {
    for (const k of Object.keys(stats)) stats[k] = 0;
    warnings.length = 0;
    droppedSettings.length = 0;
    leftOutParts.clear();
    nodeCounter = 0;
    ctx.structureCache.clear();
    ctx.renderSettings = null;
    ctx.volumeOverrides = null;
}

function main(argv = process.argv) {
    jsonMode = argv.includes('--json'); // a wrong argument stops the run too, and a tool needs the reason
    try { runCommand(argv); }
    catch (err) {
        reportStop(err?.syscall ? err.message : reasonOf(err));
        throw err;
    }
}

function runCommand(argv) {
    // Banner: every run logs which transform convention this copy emits, so any
    // regen log proves WHICH converter ran. A stale copy without this line (or
    // with a different version) is self-identifying — see the
    // stale-terrain-branch-copy trap that motivated these guards.
    console.error(`transform-convention: ${TRANSFORM_CONVENTION_VERSION}`);
    const args = parseArgs(argv);
    jsonStep = 0; jsonTotal = 0; itemCounters.clear();
    if (args['list-scenes']) { listScenesMain(args['list-scenes']); return; }
    if (!args.pkg || args.scenes.length === 0) {
        console.error('Usage: node convert.js --pkg <extracted-pkg-dir|.unitypackage> --scene <scene path suffix|guid> [--scene <...>] --project <target-project-dir> [--assetdb <file>] [--unity-project <unity-project-dir>] [--out <output.scene>] [--local-shadows off|faithful] [--json] [--verbose]\n'
            + '       node convert.js --list-scenes <extracted-pkg-dir|.unitypackage>');
        process.exit(2);
    }
    const sceneRefs = [...new Set(args.scenes)];
    if (args.out && sceneRefs.length > 1)
        fail('--out is single-scene only; multi-scene runs name outputs <project>/assets/<Scene>_unity.scene');
    const localShadows = args['local-shadows'] || 'faithful';
    if (localShadows !== 'off' && localShadows !== 'faithful')
        fail(`--local-shadows must be off|faithful (got '${localShadows}')`);

    // A raw .unitypackage is accepted wherever an extracted dir is: extract to
    // a temp dir first (the editor's stage-in-tmp flow usually pre-extracts).
    let pkgDir = args.pkg;
    const isRawPkg = unitypackage.isUnityPackageFile(pkgDir);
    jsonTotal = (isRawPkg ? 1 : 0) + 1 + (args['unity-project'] ? 1 : 0) + sceneRefs.length * 3;
    if (isRawPkg) {
        const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'unitypkg-'));
        console.error(`Package: extracting ${pkgDir} -> ${dest}`);
        unitypackage.extractUnityPackage(pkgDir, dest);
        progressStep('extract', pkgDir);
        pkgDir = dest;
    }

    const ctx = {
        pkg: buildPackageIndex(pkgDir),
        pkgDir,
        projectDir: args.project || null,
        assetDb: null,
        structureCache: new Map(),
        materialCache: new Map(),
        matHide: new Map(),     // unity material guids whose bound meshes must not render -> the reason, null for the sky and its effects
        renderSettings: null,
        volumeOverrides: null,
        matOutDir: null,
        texCopyDir: null,
        modelSeedDir: null,
        texc: null,
        matStats: { generated: 0, skippedPlain: 0, unresolvedMat: 0, texResolved: 0, texCopied: 0, texEncoded: 0, texUnresolved: 0,
            fallbackUnmappable: 0, fallbackList: [], byFamily: new Map() },
        projectPipeline: null,
        localShadows,
        verbose: !!args.verbose,
        outputs: [],           // [{path, kind}] — every file this run produced
        outputSet: new Set(),
    };
    console.error(`Package: ${ctx.pkg.size} assets indexed`);
    progressStep('index', `${ctx.pkg.size} assets indexed`);

    // Project-level pipeline state (--unity-project <unity-project-dir>): a
    // .unitypackage never ships URP pipeline assets or quality settings; a
    // real Unity project dir supplies the active RP asset (SSAO feature,
    // shadow/HDR/MSAA facts) and the quality-level volume profile that layers
    // UNDER the scene's global volume in URP's stack.
    if (args['unity-project']) {
        ctx.projectPipeline = loadUnityProjectPipeline(args['unity-project'], ctx.verbose);
        progressStep('pipeline', args['unity-project']);
    }

    // Generated .material assets and copied-in textures land under the project's
    // asset root (<project>/assets/{Materials_Unity,Textures_Unity}); the scene
    // and materials reference them relative to that root, matching how mesh
    // refs are authored. Texture copy is disabled with --no-copy-textures.
    if (ctx.projectDir) {
        ctx.matOutDir = path.join(ctx.projectDir, 'assets', kMatOutRel);
        fs.mkdirSync(ctx.matOutDir, { recursive: true });
        if (!args['no-copy-textures']) {
            ctx.texCopyDir = path.join(ctx.projectDir, 'assets', kTexCopyRel);
            fs.mkdirSync(ctx.texCopyDir, { recursive: true });
        }
        // Mesh-seeding stage root (Models_Unity). Created lazily by
        // seedPackModel so runs that resolve everything leave no empty dir.
        ctx.modelSeedDir = path.join(ctx.projectDir, 'assets', kModelSeedRel);
        // Textures ship as UASTC KTX2 (block-compressed on the GPU, pre-mipped)
        // by default; --png restores the raw-image reference/copy behavior.
        if (!args.png && ctx.texCopyDir) {
            ctx.texc = findTexc(args.texc);
            if (ctx.texc) console.error(`KTX2 encoder: ${ctx.texc}`);
            else console.error('WARNING: TextureCompiler.exe not found (build with -DBUILD_TOOLS=ON, or pass --texc/--png); falling back to raw texture copies');
        }
    }

    // Asset database (real project or explicit file).
    const dbFile = args.assetdb
        || (args.project && fs.existsSync(path.join(args.project, 'AssetDatabase.assetdb'))
            ? path.join(args.project, 'AssetDatabase.assetdb') : null);
    if (dbFile) {
        ctx.assetDb = loadAssetDb(dbFile);
        let models = 0;
        for (const v of ctx.assetDb.byStem.values()) models += v.length;
        console.error(`AssetDb: ${dbFile} (${ctx.assetDb.byGuid.size} assets, ${models} model files)`);
    } else {
        console.error('AssetDb: NONE — mesh refs seed from the pack (Models_Unity/) where possible');
    }

    // Fail fast: resolve every requested scene before converting any.
    const sceneGuids = [...new Set(sceneRefs.map((s) => resolveSceneRef(ctx, s)))];

    const sceneRecords = [];
    for (const guid of sceneGuids)
        sceneRecords.push(convertOneScene(ctx, args, guid, sceneGuids.length > 1));

    if (jsonMode) {
        const m = ctx.matStats;
        console.log(JSON.stringify({
            phase: 'summary',
            ok: true,
            scenes: sceneRecords,
            materials: {
                generated: m.generated, skippedPlain: m.skippedPlain, unresolvedMat: m.unresolvedMat,
                texResolved: m.texResolved, texEncoded: m.texEncoded, texCopied: m.texCopied,
                texUnresolved: m.texUnresolved, unmappable: m.fallbackUnmappable,
            },
            models: { seeded: ctx.outputs.filter((o) => o.kind === 'model').length },
            outputs: ctx.outputs,
        }));
    }
}

function convertOneScene(ctx, args, sceneGuid, multiScene) {
    resetPerSceneState(ctx);
    const scenePath = ctx.pkg.get(sceneGuid).assetPath;
    console.error(`Scene: ${scenePath} (${sceneGuid})`);

    const t0 = Date.now();
    progressStep('expand', scenePath);
    const st = buildFileStructure(ctx, sceneGuid, []);
    if (!st) fail(`failed to parse scene ${scenePath}`);
    console.error(`Expanded ${st.nodes.size} nodes in ${Date.now() - t0} ms`);

    // Merge the RP asset's quality-level volume profile UNDER the scene's
    // global volume (URP applies default profile -> RP profile -> scene
    // volumes; the neutral global default contributes nothing).
    if (ctx.projectPipeline && ctx.projectPipeline.rpVolumeOverrides)
        ctx.volumeOverrides = layerVolumeOverrides(
            ctx.projectPipeline.rpVolumeOverrides, ctx.volumeOverrides || {});

    const sceneName = path.basename(scenePath, '.unity');
    progressStep('emit', sceneName);
    const { text, emitted } = emitScene(ctx, st, sceneName);
    reportLeftOutParts(ctx.verbose);

    const outFile = args.out
        || (args.project ? path.join(args.project, 'assets', sceneName + '_unity.scene')
                         : sceneName + '_unity.scene');
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    writeFile(outFile, text);
    recordOutput(ctx, outFile, 'scene');
    progressStep('write', outFile);

    // A freshly converted scene supersedes any prior edit session's autosave
    // backup. The editor's crash-recovery prompt (SceneBackupRecovery) fires when
    // `<stem>.backup.scene` is NEWER than the scene, and its "restore" path opens
    // that stale backup INSTEAD of this conversion. Leaving the sibling behind makes
    // the next open offer the old content and read as "the scene wasn't saved
    // properly", so a (re)convert clears it.
    {
        const ext = path.extname(outFile);
        const backupFile = outFile.slice(0, outFile.length - ext.length) + '.backup' + ext;
        try { fs.rmSync(backupFile, { force: true }); } catch (_) { /* best-effort */ }
    }

    if (!jsonMode) printHumanReport(ctx, st, emitted, outFile, multiScene ? sceneName : null);
    if (!ctx.verbose && warnings.length)
        console.error(`(${warnings.length} warnings; rerun with --verbose)`);

    // Per-scene record for the --json summary: converted counts plus the
    // honest-drop entries of the human report.
    return {
        scene: sceneName,
        path: scenePath,
        guid: sceneGuid,
        output: path.resolve(outFile),
        entities: emitted.entities,
        meshEntities: emitted.meshEntities,
        groupEntities: emitted.groupEntities,
        materialsBound: emitted.materialsBound,
        resolvedMeshes: emitted.resolvedMeshes,
        unresolvedMeshes: emitted.unresolvedMeshes,
        seededMeshes: emitted.seededMeshes,
        lights: emitted.lights,
        warnings: warnings.length,
        lodGroups: lodSource.summarize(st),
        dropped: reportEntries(),
    };
}

// The human stats block — stdout, suppressed under --json. In multi-scene runs
// the material/texture numbers are cumulative across the scenes converted so
// far (shared-asset emission is deduplicated), which the scene-tagged header
// makes explicit.
function printHumanReport(ctx, st, emitted, outFile, sceneNameTag) {
    const s = stats;
    console.log(sceneNameTag ? `--- conversion stats: ${sceneNameTag} ---` : '--- conversion stats ---');
    console.log(`output:                    ${outFile}`);
    console.log(`nodes expanded:            ${st.nodes.size}`);
    console.log(`prefab instances expanded: ${s.prefabInstancesExpanded}`);
    console.log(`entities emitted:          ${emitted.entities} (${emitted.meshEntities} mesh, ${emitted.groupEntities} group)`);
    console.log(`extra material-part ents:  ${emitted.materialParts} (siblings for multi-material meshes)`);
    console.log(`material refs bound:       ${emitted.materialsBound}`);
    console.log(`sky/FX meshes hidden:      ${emitted.hiddenSkyFx} (engine owns sky / unmappable FX / fade without a counterpart)`);
    console.log(`.material assets generated:${ctx.matStats.generated} (skipped plain: ${ctx.matStats.skippedPlain}, unresolved .mat: ${ctx.matStats.unresolvedMat})`);
    console.log(`material textures resolved:${ctx.matStats.texResolved} (ktx2-encoded: ${ctx.matStats.texEncoded}, copied-in: ${ctx.matStats.texCopied}, unresolved: ${ctx.matStats.texUnresolved})`);

    // Honest per-scene material report: which Synty shader family each unique
    // material dispatched to, and the un-mappable shaders left at FBX default.
    console.log('--- material dispatch by Synty shader family (unique .mat) ---');
    const fams = [...ctx.matStats.byFamily.entries()]
        .sort((a, b) => (b[1].generated + b[1].plain + b[1].fallback) - (a[1].generated + a[1].plain + a[1].fallback));
    for (const [fam, c] of fams) {
        const note = c.note ? `  (${c.note})` : '';
        console.log(`  ${fam.padEnd(22)} generated ${String(c.generated).padStart(3)}  plain ${String(c.plain).padStart(3)}  fallback ${String(c.fallback).padStart(2)}${note}`);
    }
    if (ctx.matStats.fallbackList.length) {
        console.log(`un-mappable shaders: ${ctx.matStats.fallbackUnmappable} (override skipped -> FBX default, NOT smeared)`);
        for (const f of ctx.matStats.fallbackList)
            console.log(`  ${f.name}  [shader ${f.shader}]  ${f.reason}`);
    }
    if (emitted.skybox) {
        console.log(`skybox: faithful Unity cubemap -> ${emitted.skybox.relPath}`
            + (emitted.skybox.reused ? ' (bake reused)' : ''));
    }
    console.log(`mesh refs resolved:        ${emitted.resolvedMeshes}`);
    console.log(`mesh refs seeded from pack:${emitted.seededMeshes} (${emitted.seededFbxStems.size} unique fbx extracted to ${kModelSeedRel}/)`);
    console.log(`mesh refs UNRESOLVED:      ${emitted.unresolvedMeshes} (${emitted.unresolvedFbxStems.size} unique fbx)`);
    console.log(`unique static fbx used:    ${emitted.uniqueFbx.size}`);
    console.log(`skipped inactive meshes:   ${s.skippedInactive}`);
    console.log(`lights converted:          ${emitted.lights} (directional and point)`);
    if (emitted.directionalsBeyondEngineCap > 0) {
        console.log(`directionals beyond cap:   ${emitted.directionalsBeyondEngineCap} (engine lights the strongest 4 — shadows from the primary only; the rest will not contribute)`);
    }
    if (ctx.localShadows === 'off') {
        console.log(`addl-light shadows:        off — ${emitted.suppressedAdditionalLightShadows} source-flagged local shadows suppressed (--local-shadows=off)`);
    } else {
        const lt = emitted.localShadowTiers;
        console.log(`addl-light shadows:        faithful — ${lt[1] + lt[2] + lt[3]} shadowed locals emitted (tier low/med/high: ${lt[1]}/${lt[2]}/${lt[3]})`);
    }
    console.log(`lod groups seen:           ${s.lodGroups}`);
    console.log(`fbx sub-part nodes emitted:${s.fbxSubPartNodes} (multi-node prop children: glass/lids/drawers/arms)`);
    console.log(`mod-target root fallbacks: ${s.modTargetFallbacks}`);
    console.log(`mod-target conflicts:      ${s.modTargetConflicts}`);
    console.log(`material overrides bound:  ${s.materialOverridesBound} (per-renderer variant recolours resolved to their sub-part)`);
    console.log(`dropped material overrides: ${s.droppedMaterialOverrides} (multi-renderer targets that could not resolve to a node — left at FBX default, not smeared)`);
    console.log(`dropped deep TRS overrides:  ${s.droppedDeepTrsOverrides}`);
    console.log(`dropped deep prop overrides: ${s.droppedDeepPropOverrides} (${s.droppedDeepActiveDisables} were m_IsActive=0 -> possible ghost meshes)`);
    console.log(`unresolved prefab sources: ${s.unresolvedPrefabSources}`);
    console.log(`unresolved father links:   ${s.unresolvedFatherLinks}`);
    if (emitted.unresolvedFbxStems.size > 0) {
        console.log('unresolved fbx stems:');
        for (const st2 of [...emitted.unresolvedFbxStems].sort()) console.log('  ' + st2);
    }

    // Honest "what didn't carry over" summary. Printed unconditionally (not gated
    // on --verbose) so every conversion tells the user which recognized settings
    // were dropped — grouped by kind, de-duplicated, so a run is self-documenting.
    if (droppedSettings.length) {
        console.log('--- recognized settings dropped (no engine mapping) ---');
        for (const { kind, detail } of reportEntries()) console.log(`  [${kind}] ${detail}`);
    } else {
        console.log('recognized settings dropped: none');
    }
}

// CLI entry. Gated so unit-style checks can require() the material-mapping
// functions (classifyMaterial / buildTriplanarDoc / buildMaterialDoc /
// parseUnityMat) without running a conversion.
if (require.main === module) main();

module.exports = {
    main,
    // Static mesh library entry points for authoring recipes.
    readUnityMesh, encodeUnityMeshGlb: encodeGlb,
    classifyMaterial, buildTriplanarDoc, buildMaterialDoc, buildWaterDoc, buildFallsDoc, parseUnityMat,
    // Surface-shader refresh (exercised by tests/surface-shader-refresh.test.mjs).
    ensureSurfaceShaderCopied, classifySurfaceShaderDest, hashShaderText,
    // Prefab reference and native-model regression coverage.
    buildPackageIndex, buildFileStructure, emitScene, resolveMeshAsset,
    summarizeLodGroups: lodSource.summarize,
    // Transform convention (exercised by tests/transform-convention.test.mjs).
    TRANSFORM_CONVENTION_VERSION,
    conj, qMul, qRotate, kYFlip, emitObjectQuat, emitDirectionalQuat, composeWorldTRS,
    // Ambient colour space (exercised by tests/ambient-linearization.test.mjs).
    srgbToLinear, linearizeAmbientColor, emitAmbientLightLines,
    // ColorLookup strip -> .cube (exercised by tests/user-lut-transcode.test.mjs).
    decodePng, bakeLookupCubeLut,
    // Tonemapping -> look (exercised by tests/look-mapping.test.mjs).
    lookForTonemapping,
};
