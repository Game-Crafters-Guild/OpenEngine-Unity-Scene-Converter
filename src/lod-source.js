'use strict';

// Source metadata only. These records do not select or emit engine LODs.
// All references retain the owning Unity file namespace and integer-string ID.
function indexDocuments(docs) {
    const index = new Map();
    for (const doc of docs) {
        // Keep the parser single-owner, but do not retain embedded vertex/image
        // blobs through the cached FileStructure after this parse finishes.
        index.set(doc.anchor, ['43', '28'].includes(doc.classId)
            ? { ...doc, data: { serializedVersion: doc.data?.serializedVersion } } : doc);
    }
    return index;
}

// The id of a reference for a report.
function idText(reference) {
    const id = reference?.fileID;
    return id === undefined || id === null || typeof id === 'object' ? 'no id' : String(id);
}

function sourceReference(raw, scope, documents, expectedClass) {
    if (!raw || String(raw.fileID) === '0') return null;
    const fileID = idText(raw), guid = String(raw.guid || scope).toLowerCase();
    if (!/^-?\d+$/.test(fileID) || !/^[0-9a-f]{32}$/.test(guid))
        throw new Error(`Invalid source reference ${guid}/${fileID}`);
    const ref = { guid, fileID };
    if (!raw.guid) {
        const doc = documents.get(fileID);
        if (!doc || doc.classId !== expectedClass)
            throw new Error(`Expected local class ${expectedClass}: ${guid}/${fileID}`);
        ref.embedded = true;
        if (expectedClass === '43') ref.serializedVersion = String(doc.data?.serializedVersion ?? 'unknown');
    }
    return ref;
}

function numeric(raw, label, min = -Infinity, max = Infinity) {
    if (!['number', 'string'].includes(typeof raw) || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(String(raw)))
        throw new Error(`Invalid LODGroup ${label}`);
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max)
        throw new Error(`Invalid LODGroup ${label}`);
    return value;
}
function flag(raw, label) {
    const value = numeric(raw, label, 0, 1);
    if (value !== 0 && value !== 1) throw new Error(`Invalid LODGroup ${label}`);
    return value === 1;
}

// `leaveOut(owner node or null, error)` takes a group that cannot be read; the other groups are kept.
function readGroups(st, docs, leaveOut) {
    for (const doc of docs) {
        if (doc.classId !== '205' || doc.stripped) continue;
        const go = doc.data?.m_GameObject;
        const ownerNodeId = go && !go.guid && st.anchorTypes.get(go.fileID) === '1' ? st.anchorToNode.get(go.fileID) : null;
        try {
            const group = readGroup(st, doc, ownerNodeId);
            st.lodGroups.push(group);
            st.anchorToLodGroup.set(doc.anchor, group);
        } catch (err) {
            leaveOut(st.nodes.get(ownerNodeId) ?? null, err);
        }
    }
}

// True for an entry that shows no mesh: it is empty, or its renderer is of another kind (trail, line, particle system,
// sprite, billboard, effect graph).
const isWithoutMesh = (st, ref) =>
    String(ref?.fileID) === '0' || (!!ref && !ref.guid && ['96', '120', '199', '212', '227', '73398921'].includes(st.documents.get(ref.fileID)?.classId));

function readGroup(st, doc, ownerNodeId) {
    const d = doc.data;
    if (!ownerNodeId) throw new Error(`Unresolved LODGroup owner ${st.sourceGuid}/${doc.anchor}`);
    if (!Array.isArray(d.m_LODs)) throw new Error(`Invalid LODGroup m_LODs ${doc.anchor}`);
    const p = d.m_LocalReferencePoint;
    const fadeMode = numeric(d.m_FadeMode, 'm_FadeMode', 0, 2);
    if (!Number.isInteger(fadeMode)) throw new Error('Invalid LODGroup m_FadeMode');
    return {
        source: { guid: st.sourceGuid, fileID: doc.anchor }, ownerNodeId, instancePath: [],
        enabled: flag(d.m_Enabled, 'm_Enabled'),
        localReferencePoint: ['x', 'y', 'z'].map(k => numeric(p?.[k], `m_LocalReferencePoint.${k}`)),
        size: numeric(d.m_Size, 'm_Size', 0), fadeMode,
        animateCrossFading: flag(d.m_AnimateCrossFading, 'm_AnimateCrossFading'),
        lastLodIsBillboard: flag(d.m_LastLODIsBillboard, 'm_LastLODIsBillboard'),
        levels: d.m_LODs.map((level, index) => {
            if (!Array.isArray(level?.renderers)) throw new Error(`Invalid LODGroup renderers ${index}`);
            return {
                screenRelativeHeight: numeric(level.screenRelativeHeight, 'screenRelativeHeight', 0, 1),
                fadeTransitionWidth: numeric(level.fadeTransitionWidth, 'fadeTransitionWidth', 0, 1),
                renderers: level.renderers.filter(member => !isWithoutMesh(st, member?.renderer)).map(member => {
                    const ref = member?.renderer;
                    const nodeId = ref && !ref.guid && st.anchorToNode.get(ref.fileID);
                    if (!nodeId || !['23', '137'].includes(st.anchorTypes.get(ref.fileID)))
                        throw new Error(`Unresolved LODGroup renderer ${st.sourceGuid}/${idText(ref)}`);
                    return { source: { guid: st.sourceGuid, fileID: ref.fileID }, nodeId };
                }),
            };
        }),
        // A source record remains inspectable when an effective override is unsupported.
        // Callers MUST check this list before using its original scalar/level values.
        unsupportedOverrides: [],
    };
}

// An instance that adds or removes objects can change what a group selects, and no record is adjusted for it.
// The note goes through nested members even if their own file has no group.
function recordStructuralOperations(st, sub, doc) {
    st.unsupportedStructuralOperations.push(...sub.unsupportedStructuralOperations);
    for (const container of [doc.data, doc.data?.m_Modification])
        for (const key of ['m_RemovedComponents', 'm_RemovedGameObjects', 'm_AddedComponents', 'm_AddedGameObjects']) {
            const value = container?.[key];
            if (value != null && (!Array.isArray(value) || value.length))
                st.unsupportedStructuralOperations.push(`${st.sourceGuid}/${doc.anchor}:${key}`);
        }
}

function cloneGroups(st, sub, map, instanceId, modifications) {
    const clones = new Map();
    for (const group of sub.lodGroups) {
        const clone = structuredClone(group);
        clone.ownerNodeId = map.get(group.ownerNodeId);
        clone.instancePath.unshift({ guid: st.sourceGuid, fileID: instanceId });
        for (const level of clone.levels) for (const member of level.renderers) member.nodeId = map.get(member.nodeId);
        clones.set(group, clone);
        st.lodGroups.push(clone);
    }
    const handled = new Set(), problems = [];
    for (const mod of modifications) {
        const target = mod?.target, propertyPath = typeof mod?.propertyPath === 'string' ? mod.propertyPath : '';
        const group = target && sub.anchorToLodGroup.get(target.fileID);
        if (!group) {
            if (/^(m_LODs|m_LocalReferencePoint|(m_Size|m_FadeMode|m_AnimateCrossFading|m_LastLODIsBillboard)$)/.test(propertyPath)) {
                problems.push(`Unresolved LODGroup override ${idText(target)}`);
                handled.add(mod);
            }
            continue;
        }
        if (String(target.guid || '').toLowerCase() !== sub.sourceGuid) {
            problems.push(`LODGroup override target ${target.guid ?? 'no guid'}/${target.fileID} is outside the prefab`);
            handled.add(mod);
            continue;
        }
        clones.get(group).unsupportedOverrides.push({
            instance: { guid: st.sourceGuid, fileID: instanceId },
            target: { guid: sub.sourceGuid, fileID: target.fileID },
            propertyPath, value: mod.value ?? null,
            objectReference: mod.objectReference ? structuredClone(mod.objectReference) : null,
        });
        if (kMembersRe.test(propertyPath)) problems.push('A change of the members of a LOD group, or of its on/off state, so all its levels are in the scene');
        handled.add(mod);
    }
    return { clones, handled, problems };
}

// The source shows one level of a group at a time, and a mesh of the engine has its own levels. So the scene gets the
// first level that shows a mesh, and this gives the mesh objects of the levels after it. An object that another group
// shows is not one of them. A group that is off shows all levels, and so does one whose members a prefab instance
// changes, because these are not known. `unlikeFirst` has a mesh object of the first level for each group with a later
// level of the same model that has another material. `biases` has the level bias of the mesh objects of the first level
// whose model has a mesh in a later one that the first level does not show.
const kMembersRe = /^(m_Enabled$|m_LODs\.Array\.(size$|data\[\d+\]\.renderers))/;
function meshesOfLaterLevels(st, isMeshNode, isShown) {
    const shown = new Set(), later = new Set(), unlikeFirst = new Set(), biases = new Map();
    for (const group of st.lodGroups) {
        if (!group.enabled || group.unsupportedOverrides.some(change => kMembersRe.test(change.propertyPath))) continue;
        const levels = group.levels.map((level, index) => ({ height: heightOf(group, index), nodes: level.renderers.map(member => st.nodes.get(member.nodeId)).filter(isMeshNode) }))
            .filter(level => level.nodes.length);
        const first = levels.findIndex(level => level.nodes.some(isShown));
        if (first < 0) continue;
        for (const node of levels[first].nodes) shown.add(node);
        for (let index = first + 1; index < levels.length; ++index) {
            const bias = levelBias(levels.slice(0, index).map(level => level.height), first);
            for (const node of levels[index].nodes) {
                later.add(node);
                const near = levels[first].nodes.filter(other => isShown(other) && other.meshRef && other.meshRef.guid === node.meshRef?.guid);
                if (near.length && hasOtherMaterial(guidsOf(node), near)) unlikeFirst.add(near[0]);
                if (!near.some(other => other.meshRef.fileID === node.meshRef.fileID)) for (const other of near) biases.set(other, bias);
            }
        }
    }
    return { later: new Set([...later].filter(node => !shown.has(node))), unlikeFirst, biases };
}
// The height of the object, as a share of the picture, at which the source goes from this level to the next one.
function heightOf(group, index) {
    const change = group.unsupportedOverrides.findLast(({ propertyPath }) => propertyPath === `m_LODs.Array.data[${index}].screenRelativeHeight`);
    return change ? parseFloat(change.value) : group.levels[index].screenRelativeHeight;
}
// The same heights in the engine, for the levels that come with a model. The engine measures the sphere around the mesh,
// and the source the longest side of the group. The sphere is wider by the root of 2 for a box with two long sides: a
// pole has a factor of 1 and a cube one of 1.73.
const kEngineHeights = [0.5, 0.2, 0.08].map(height => height * Math.SQRT1_2);
// The steps of log2 that an object keeps its levels longer than the engine does, as the mean of all its switches.
function levelBias(heights, first) {
    const steps = kEngineHeights.slice(first, heights.length).map((height, i) => Math.log2(height / heights[first + i])).filter(Number.isFinite);
    return steps.length ? Math.floor(steps.reduce((sum, step) => sum + step) / steps.length * 100 + 0.5) / 100 : 0;
}
const guidsOf = node => node.materialRefs.map(ref => ref?.guid);
const hasOtherMaterial = (guids, nodes) => {
    const known = new Set(nodes.flatMap(guidsOf));
    return guids.some(guid => guid && !known.has(guid));
};

function unsupportedBindings(node) {
    const result = [];
    if (node.meshRef?.embedded) result.push(`embedded Mesh ${node.meshRef.guid}/${node.meshRef.fileID} v${node.meshRef.serializedVersion}`);
    (node.materialRefs || []).forEach((ref, slot) => {
        if (ref?.embedded) result.push(`embedded Material ${ref.guid}/${ref.fileID} slot ${slot}`);
    });
    return result;
}

// Project final bindings from the nodes, never from a stale copy in a group.
function summarize(st) {
    return st.lodGroups.map(group => ({ ...group,
        effectiveSourceKnown: group.unsupportedOverrides.length === 0 && st.unsupportedStructuralOperations.length === 0,
        runtimeSelectionSupported: false,
        levels: group.levels.map(level => ({ ...level, renderers: level.renderers.map(member => {
            const node = st.nodes.get(member.nodeId);
            return { ...member, name: node.name, active: node.active, rendererEnabled: node.rendererEnabled,
                meshRef: node.meshRef, materialRefs: node.materialRefs,
                unsupported: [...unsupportedBindings(node), ...(node.skinned ? ['skinned renderer'] : [])] };
        }) })),
    }));
}

module.exports = { indexDocuments, idText, sourceReference, readGroups, cloneGroups, recordStructuralOperations, meshesOfLaterLevels, hasOtherMaterial, unsupportedBindings, summarize };
