using System.Globalization;
using System.Text.RegularExpressions;

namespace GameEngine.UnityConverter;

// Source records, not an engine renderer-group selection contract.
internal sealed record LodRenderer(UnityObjectReference Source, string NodeId);
internal sealed record LodLevel(double ScreenRelativeHeight, double FadeTransitionWidth, List<LodRenderer> Renderers);
internal sealed class LodSourceGroup
{
    public required UnityObjectReference Source;
    public required string OwnerNodeId;
    public List<UnityObjectReference> InstancePath = [];
    public bool Enabled, AnimateCrossFading, LastLodIsBillboard;
    public required double[] LocalReferencePoint;
    public double Size, FadeMode;
    public List<LodLevel> Levels = [];
    public List<JsonObj> UnsupportedOverrides = [];

    public LodSourceGroup Clone(Dictionary<string, string> map, UnityObjectReference instance) => new()
    {
        Source = Source, OwnerNodeId = map[OwnerNodeId], InstancePath = [instance, .. InstancePath],
        Enabled = Enabled, AnimateCrossFading = AnimateCrossFading, LastLodIsBillboard = LastLodIsBillboard,
        LocalReferencePoint = [.. LocalReferencePoint], Size = Size, FadeMode = FadeMode,
        Levels = [.. Levels.Select(l => l with { Renderers = [.. l.Renderers.Select(r => r with { NodeId = map[r.NodeId] })] })],
        UnsupportedOverrides = [.. UnsupportedOverrides],
    };
}

internal static class LodSource
{
    public static Dictionary<string, UnityYamlDoc> IndexDocuments(List<UnityYamlDoc> docs) => docs.ToDictionary(d => d.Anchor,
        d => d.ClassId is "43" or "28" ? new UnityYamlDoc
        {
            ClassId = d.ClassId, Anchor = d.Anchor, Stripped = d.Stripped, Type = d.Type,
            Data = new YamlMap { ["serializedVersion"] = d.Data?["serializedVersion"] },
        } : d);

    public static UnityObjectReference? Reference(YamlMap? raw, FileStructure scope, string expectedClass)
    {
        if (raw == null || raw.Str("fileID") == "0") return null;
        string id = raw.Str("fileID") ?? "no id", guid = (raw.Str("guid") ?? scope.SourceGuid).ToLowerInvariant();
        if (!Regex.IsMatch(id, @"^-?[0-9]+$") || !Regex.IsMatch(guid, "^[0-9a-f]{32}$"))
            throw new InvalidDataException($"Invalid source reference {guid}/{id}");
        bool embedded = string.IsNullOrEmpty(raw.Str("guid"));
        string? version = null;
        if (embedded)
        {
            if (!scope.Documents.TryGetValue(id, out UnityYamlDoc? doc) || doc.ClassId != expectedClass)
                throw new InvalidDataException($"Expected local class {expectedClass}: {guid}/{id}");
            if (expectedClass == "43") version = doc.Data?.Str("serializedVersion") ?? "unknown";
        }
        return new UnityObjectReference(guid, id, embedded, version);
    }

    private static double Numeric(object? raw, string label, double min = double.NegativeInfinity, double max = double.PositiveInfinity)
    {
        if (raw is not string text || !Regex.IsMatch(text, @"^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$") ||
            !double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out double value) ||
            !double.IsFinite(value) || value < min || value > max)
            throw new InvalidDataException($"Invalid LODGroup {label}");
        return value;
    }
    private static bool Flag(object? raw, string label)
    {
        double value = Numeric(raw, label, 0, 1);
        if (value != 0 && value != 1) throw new InvalidDataException($"Invalid LODGroup {label}");
        return value == 1;
    }

    // `leaveOut(owner node or null, error)` takes a group that cannot be read; the other groups are kept.
    public static void ReadGroups(FileStructure st, List<UnityYamlDoc> docs, Action<SceneNode?, Exception> leaveOut)
    {
        foreach (UnityYamlDoc doc in docs)
        {
            if (doc.ClassId != "205" || doc.Stripped) continue;
            YamlMap? go = doc.Data?.Map("m_GameObject");
            string? id = go?.Str("fileID");
            string? owner = id != null && string.IsNullOrEmpty(go?.Str("guid")) && st.AnchorTypes.GetValueOrDefault(id) == "1"
                ? st.AnchorToNode.GetValueOrDefault(id) : null;
            try
            {
                LodSourceGroup group = ReadGroup(st, doc, owner);
                st.LodGroups.Add(group);
                st.AnchorToLodGroup[doc.Anchor] = group;
            }
            catch (InvalidDataException err)
            {
                leaveOut(st.TryGet(owner), err);
            }
        }
    }

    // True for an entry that shows no mesh: it is empty, or its renderer is of another kind (trail, line, particle system,
    // sprite, billboard, effect graph).
    private static bool IsWithoutMesh(FileStructure st, YamlMap? reference, string? rendererId) =>
        rendererId == "0" || (rendererId != null && string.IsNullOrEmpty(reference?.Str("guid"))
            && st.Documents.GetValueOrDefault(rendererId)?.ClassId is "96" or "120" or "199" or "212" or "227" or "73398921");

    private static LodSourceGroup ReadGroup(FileStructure st, UnityYamlDoc doc, string? owner)
    {
        YamlMap d = doc.Data ?? new();
        if (owner == null)
            throw new InvalidDataException($"Unresolved LODGroup owner {st.SourceGuid}/{doc.Anchor}");
        if (d.List("m_LODs") is not YamlList levels) throw new InvalidDataException($"Invalid LODGroup m_LODs {doc.Anchor}");
        YamlMap? p = d.Map("m_LocalReferencePoint");
        double fadeMode = Numeric(d["m_FadeMode"], "m_FadeMode", 0, 2);
        if (fadeMode != Math.Truncate(fadeMode)) throw new InvalidDataException("Invalid LODGroup m_FadeMode");
        var group = new LodSourceGroup
        {
            Source = new(st.SourceGuid, doc.Anchor), OwnerNodeId = owner,
            Enabled = Flag(d["m_Enabled"], "m_Enabled"),
            LocalReferencePoint = [.. new[] { "x", "y", "z" }.Select(k => Numeric(p?[k], $"m_LocalReferencePoint.{k}"))],
            Size = Numeric(d["m_Size"], "m_Size", 0), FadeMode = fadeMode,
            AnimateCrossFading = Flag(d["m_AnimateCrossFading"], "m_AnimateCrossFading"),
            LastLodIsBillboard = Flag(d["m_LastLODIsBillboard"], "m_LastLODIsBillboard"),
        };
        foreach (object? item in levels)
        {
            if (item is not YamlMap level || level.List("renderers") is not YamlList members)
                throw new InvalidDataException($"Invalid LODGroup renderers {group.Levels.Count}");
            var renderers = new List<LodRenderer>();
            foreach (object? member in members)
            {
                YamlMap? reference = (member as YamlMap)?.Map("renderer");
                string? rendererId = reference?.Str("fileID");
                if (IsWithoutMesh(st, reference, rendererId)) continue;
                string? node = rendererId != null && string.IsNullOrEmpty(reference?.Str("guid")) ? st.AnchorToNode.GetValueOrDefault(rendererId) : null;
                if (node == null || st.AnchorTypes.GetValueOrDefault(rendererId!) is not ("23" or "137"))
                    throw new InvalidDataException($"Unresolved LODGroup renderer {st.SourceGuid}/{rendererId ?? "no id"}");
                renderers.Add(new(new(st.SourceGuid, rendererId!), node));
            }
            group.Levels.Add(new(Numeric(level["screenRelativeHeight"], "screenRelativeHeight", 0, 1),
                Numeric(level["fadeTransitionWidth"], "fadeTransitionWidth", 0, 1), renderers));
        }
        return group;
    }

    // An instance that adds or removes objects can change what a group selects, and no record is adjusted for it.
    // The note goes through nested members even if their own file has no group.
    public static void RecordStructuralOperations(FileStructure st, FileStructure sub, UnityYamlDoc doc)
    {
        st.UnsupportedStructuralOperations.AddRange(sub.UnsupportedStructuralOperations);
        foreach (YamlMap? container in new[] { doc.Data, doc.Data?.Map("m_Modification") })
            foreach (string key in new[] { "m_RemovedComponents", "m_RemovedGameObjects", "m_AddedComponents", "m_AddedGameObjects" })
                if (container?[key] is { } value && (value is not YamlList list || list.Count > 0))
                    st.UnsupportedStructuralOperations.Add($"{st.SourceGuid}/{doc.Anchor}:{key}");
    }

    public static (Dictionary<LodSourceGroup, LodSourceGroup> Clones, HashSet<YamlMap> Handled, List<string> Problems) CloneGroups(
        FileStructure st, FileStructure sub, Dictionary<string, string> map, string instanceId, YamlList? modifications)
    {
        var clones = new Dictionary<LodSourceGroup, LodSourceGroup>();
        foreach (LodSourceGroup group in sub.LodGroups)
        {
            LodSourceGroup clone = group.Clone(map, new(st.SourceGuid, instanceId));
            clones[group] = clone;
            st.LodGroups.Add(clone);
        }
        var handled = new HashSet<YamlMap>();
        var problems = new List<string>();
        foreach (object? raw in modifications ?? [])
        {
            if (raw is not YamlMap mod) continue;
            YamlMap? target = mod.Map("target");
            string? id = target?.Str("fileID");
            LodSourceGroup? group = id != null ? sub.AnchorToLodGroup.GetValueOrDefault(id) : null;
            if (group == null)
            {
                if (mod.Str("propertyPath")?.StartsWith("m_LODs", StringComparison.Ordinal) == true ||
                    mod.Str("propertyPath")?.StartsWith("m_LocalReferencePoint", StringComparison.Ordinal) == true ||
                    mod.Str("propertyPath") is "m_Size" or "m_FadeMode" or "m_AnimateCrossFading" or "m_LastLODIsBillboard")
                {
                    problems.Add($"Unresolved LODGroup override {id ?? "no id"}");
                    handled.Add(mod);
                }
                continue;
            }
            if (target?.Str("guid")?.ToLowerInvariant() != sub.SourceGuid)
            {
                problems.Add($"LODGroup override target {target?.Str("guid") ?? "no guid"}/{id} is outside the prefab");
                handled.Add(mod);
                continue;
            }
            clones[group].UnsupportedOverrides.Add(new JsonObj
            {
                ["instance"] = RefJson(new(st.SourceGuid, instanceId)), ["target"] = RefJson(new(sub.SourceGuid, id!)),
                ["propertyPath"] = mod.Str("propertyPath") ?? "", ["value"] = ToJson(mod["value"]),
                ["objectReference"] = ToJson(mod["objectReference"]),
            });
            if (kMembersRe.IsMatch(mod.Str("propertyPath") ?? "")) problems.Add("A change of the members of a LOD group, or of its on/off state, so all its levels are in the scene");
            handled.Add(mod);
        }
        return (clones, handled, problems);
    }

    // The source shows one level of a group at a time, and a mesh of the engine has its own levels. So the scene gets the
    // first level that shows a mesh, and this gives the mesh objects of the levels after it. An object that another group
    // shows is not one of them. A group that is off shows all levels, and so does one whose members a prefab instance
    // changes, because these are not known. UnlikeFirst has a mesh object of the first level for each group with a later
    // level of the same model that has another material. Biases has the level bias of the mesh objects of the first level
    // whose model has a mesh in a later one that the first level does not show.
    public static (HashSet<SceneNode> Later, HashSet<SceneNode> UnlikeFirst, Dictionary<SceneNode, double> Biases) MeshesOfLaterLevels(FileStructure st, Func<SceneNode, bool> isMeshNode, Func<SceneNode, bool> isShown)
    {
        var shown = new HashSet<SceneNode>();
        var later = new HashSet<SceneNode>();
        var unlikeFirst = new HashSet<SceneNode>();
        var biases = new Dictionary<SceneNode, double>();
        foreach (LodSourceGroup group in st.LodGroups)
        {
            if (!group.Enabled || group.UnsupportedOverrides.Any(change => kMembersRe.IsMatch((string)change["propertyPath"]!))) continue;
            List<(double Height, List<SceneNode> Nodes)> levels = [.. group.Levels
                .Select((level, index) => (HeightOf(group, index), level.Renderers.Select(member => st.Get(member.NodeId)).Where(isMeshNode).ToList()))
                .Where(level => level.Item2.Count > 0)];
            int first = levels.FindIndex(level => level.Nodes.Any(isShown));
            if (first < 0) continue;
            shown.UnionWith(levels[first].Nodes);
            for (int index = first + 1; index < levels.Count; ++index)
            {
                double bias = LevelBias([.. levels.Take(index).Select(level => level.Height)], first);
                foreach (SceneNode node in levels[index].Nodes)
                {
                    later.Add(node);
                    List<SceneNode> near = levels[first].Nodes.FindAll(other => isShown(other) && other.MeshRef != null && other.MeshRef.Guid == node.MeshRef?.Guid);
                    if (near.Count > 0 && HasOtherMaterial(node.MaterialRefs.Select(reference => reference?.Guid), near)) unlikeFirst.Add(near[0]);
                    if (near.Exists(other => other.MeshRef!.FileId == node.MeshRef!.FileId)) continue;
                    foreach (SceneNode other in near) biases[other] = bias;
                }
            }
        }
        later.ExceptWith(shown);
        return (later, unlikeFirst, biases);
    }

    // The height of the object, as a share of the picture, at which the source goes from this level to the next one.
    private static double HeightOf(LodSourceGroup group, int index)
    {
        JsonObj? change = group.UnsupportedOverrides.FindLast(entry => (string)entry["propertyPath"]! == $"m_LODs.Array.data[{index}].screenRelativeHeight");
        return change != null ? SceneStructure.AsNum(change["value"], double.NaN) : group.Levels[index].ScreenRelativeHeight;
    }

    // The same heights in the engine, for the levels that come with a model. The engine measures the sphere around the
    // mesh, and the source the longest side of the group. The sphere is wider by the root of 2 for a box with two long
    // sides: a pole has a factor of 1 and a cube one of 1.73.
    private const double kRootOfHalf = 0.7071067811865476;
    private static readonly double[] kEngineHeights = [0.5 * kRootOfHalf, 0.2 * kRootOfHalf, 0.08 * kRootOfHalf];

    // The steps of log2 that an object keeps its levels longer than the engine does, as the mean of all its switches.
    private static double LevelBias(List<double> heights, int first)
    {
        List<double> steps = [.. kEngineHeights.Zip(heights, (engine, source) => Math.Log2(engine / source)).Skip(first).Where(double.IsFinite)];
        return steps.Count > 0 ? Math.Floor(steps.Sum() / steps.Count * 100 + 0.5) / 100 : 0;
    }

    public static bool HasOtherMaterial(IEnumerable<string?> guids, List<SceneNode> nodes) =>
        guids.Any(guid => guid != null && !nodes.Exists(node => node.MaterialRefs.Exists(reference => reference?.Guid == guid)));

    private static readonly Regex kMembersRe = new(@"^(m_Enabled$|m_LODs\.Array\.(size$|data\[[0-9]+\]\.renderers))", RegexOptions.Compiled);

    public static List<string> UnsupportedBindings(SceneNode node)
    {
        var result = new List<string>();
        if (node.MeshRef is { Embedded: true } mesh)
            result.Add($"embedded Mesh {mesh.Guid}/{mesh.FileId} v{mesh.SerializedVersion}");
        for (int i = 0; i < node.MaterialRefs.Count; ++i)
            if (node.MaterialRefs[i] is { Embedded: true } mat) result.Add($"embedded Material {mat.Guid}/{mat.FileId} slot {i}");
        return result;
    }
    private static object? ToJson(object? raw)
    {
        if (raw is YamlMap map) { var obj = new JsonObj(); foreach (string k in map.Keys) obj[k] = ToJson(map[k]); return obj; }
        if (raw is YamlList list) return new JsonArr(list.Select(ToJson));
        return raw;
    }
    private static JsonObj? RefJson(UnityObjectReference? r)
    {
        if (r == null) return null;
        var obj = new JsonObj { ["guid"] = r.Guid, ["fileID"] = r.FileId };
        if (r.Embedded) obj["embedded"] = true;
        if (r.SerializedVersion != null) obj["serializedVersion"] = r.SerializedVersion;
        return obj;
    }
    public static JsonArr Summarize(FileStructure st) => new(st.LodGroups.Select(g => new JsonObj
    {
        ["source"] = RefJson(g.Source), ["ownerNodeId"] = g.OwnerNodeId,
        ["instancePath"] = new JsonArr(g.InstancePath.Select(RefJson)), ["enabled"] = g.Enabled,
        ["localReferencePoint"] = g.LocalReferencePoint, ["size"] = g.Size, ["fadeMode"] = g.FadeMode,
        ["animateCrossFading"] = g.AnimateCrossFading, ["lastLodIsBillboard"] = g.LastLodIsBillboard,
        ["levels"] = new JsonArr(g.Levels.Select(l => new JsonObj
        {
            ["screenRelativeHeight"] = l.ScreenRelativeHeight, ["fadeTransitionWidth"] = l.FadeTransitionWidth,
            ["renderers"] = new JsonArr(l.Renderers.Select(r =>
            {
                SceneNode node = st.Get(r.NodeId);
                return new JsonObj
                {
                    ["source"] = RefJson(r.Source), ["nodeId"] = r.NodeId, ["name"] = node.Name,
                    ["active"] = node.Active, ["rendererEnabled"] = node.RendererEnabled,
                    ["meshRef"] = RefJson(node.MeshRef), ["materialRefs"] = new JsonArr(node.MaterialRefs.Select(RefJson)),
                    ["unsupported"] = new JsonArr(UnsupportedBindings(node).Concat(node.Skinned ? ["skinned renderer"] : [])),
                };
            })),
        })),
        ["unsupportedOverrides"] = new JsonArr(g.UnsupportedOverrides),
        ["effectiveSourceKnown"] = g.UnsupportedOverrides.Count == 0 && st.UnsupportedStructuralOperations.Count == 0,
        ["runtimeSelectionSupported"] = false,
    }));
}
