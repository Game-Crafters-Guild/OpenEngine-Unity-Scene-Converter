namespace GameEngine.UnityConverter;

// File IDs stay strings: Unity's serialized IDs can exceed double precision.
internal sealed record UnityObjectReference(string Guid, string? FileId, bool Embedded = false, string? SerializedVersion = null);

internal sealed class LightInfo
{
    public required string? Type; // "directional" | "point"; null for a type without a counterpart
    public double[] Color = [1, 1, 1];
    public double Intensity = 1;
    public double Range = 10;
    public bool Shadows;
    public bool Enabled;

    public LightInfo Clone()
    {
        var c = (LightInfo)MemberwiseClone();
        c.Color = [.. Color];
        return c;
    }
}

/// What a node is in a model: nothing, its root, or an object below the root.
internal enum ModelPart { None, Root, Part }

/// One scene-graph node — port of convert.js makeNode()/cloneNode(). The
/// `Father` field carries the same three states the JS uses: null =
/// unresolved (pre-pass-6) or root (post-pass-6), "ROOT" = transient
/// sentinel, otherwise a node id.
internal sealed class SceneNode
{
    public string Id = "";
    public string Name = "";
    public bool Active = true;
    public double[] Pos = [0, 0, 0];
    public double[] Rot = [0, 0, 0, 1];
    public double[] Scale = [1, 1, 1];
    public string FatherAnchor = "0";
    public string? Father;
    public List<string> Children = [];
    public UnityObjectReference? MeshRef;
    public string? MeshName; // the name of the mesh in its model; a later change of the name of the object leaves it
    public string? MeshPrimitive;
    public double MatCount = 1;
    public List<UnityObjectReference?> MaterialRefs = [];
    // Name and slot -> guid, of the levels that the model has after this mesh.
    public Dictionary<(string Level, int Slot), string?> LaterLevelMaterials = [];
    public IReadOnlyList<string?> MatGuids => MaterialRefs.Select(r => r is { Embedded: false } ? r.Guid : null).ToArray();
    public double CastMode = 1; // Unity's: 0 off, 1 on, 2 two-sided, 3 shadows only
    public bool ReceiveShadows = true;
    public bool RendererEnabled = true;
    public bool Skinned;
    public bool IsBone; // an object without a mesh in a skinned model: its place in the scene is not known
    public ModelPart ModelPart;
    public LightInfo? Light;
    public double? UrpShadowTier;
    public Dictionary<string, bool> SkippedComponents = []; // class id of SkippedComponents.kReports -> is it on
    public List<(string Kind, string Reason)> Problems = []; // what this object goes without, reported when it is in the scene
    public double Order;

    public static SceneNode Make(string? name)
    {
        return new SceneNode { Id = "n" + (++G.NodeCounter), Name = name ?? "" };
    }

    public SceneNode Clone()
    {
        var c = new SceneNode
        {
            Id = "n" + (++G.NodeCounter),
            Name = Name,
            Active = Active,
            Pos = [.. Pos],
            Rot = [.. Rot],
            Scale = [.. Scale],
            FatherAnchor = FatherAnchor,
            Father = Father,
            Children = [],
            MeshRef = MeshRef,
            MeshName = MeshName,
            MeshPrimitive = MeshPrimitive,
            MatCount = MatCount,
            MaterialRefs = [.. MaterialRefs],
            LaterLevelMaterials = new(LaterLevelMaterials),
            CastMode = CastMode,
            ReceiveShadows = ReceiveShadows,
            RendererEnabled = RendererEnabled,
            Skinned = Skinned,
            IsBone = IsBone,
            ModelPart = ModelPart,
            Light = Light?.Clone(),
            UrpShadowTier = UrpShadowTier,
            SkippedComponents = new(SkippedComponents),
            Problems = [.. Problems],
            Order = Order,
        };
        return c;
    }

    // A skinned mesh is not converted: the object goes without it, and the report names the object when the mesh is on.
    public void MarkSkinned(bool isOn = true)
    {
        Skinned = true;
        SkippedComponents["137"] = isOn;
    }

    // Full scoped references own the slots; the GUID-only view is derived.
    public void SetMaterialReference(int idx, UnityObjectReference? reference)
    {
        while (MaterialRefs.Count <= idx) MaterialRefs.Add(null);
        MaterialRefs[idx] = reference;
    }

    public string? GetMatGuid(int idx) => idx >= 0 && idx < MaterialRefs.Count && MaterialRefs[idx] is { Embedded: false } reference ? reference.Guid : null;
}

/// Parsed file structure — nodes in insertion order plus anchor aliases.
/// An object of a model, or a component of the class Type of it. LevelOf is the node of the mesh that a later level belongs to.
internal sealed record ModelObjectWithoutNode(string Name, string Type, string? LevelOf);

internal sealed class FileStructure
{
    public bool IsFbx;
    public bool IsSkinnedModel;
    public string? SoleMeshId; // of a model: the node of its mesh, when it has one mesh
    public bool IsRootListed; // of a model: the ids at its root are known
    public bool HasPartIds; // of a model: the ids below its root are known
    public bool? HasAllIds; // see SceneStructure.HasAllIds; set at once for a model
    public readonly Dictionary<string, ModelObjectWithoutNode> ObjectsWithoutNode = []; // of a model, by id
    public string SourceGuid = "";
    public Dictionary<string, UnityYamlDoc> Documents = [];
    public List<LodSourceGroup> LodGroups = [];
    public Dictionary<string, LodSourceGroup> AnchorToLodGroup = [];
    public List<string> UnsupportedStructuralOperations = [];
    public readonly List<string> NodeOrder = [];
    public readonly Dictionary<string, SceneNode> NodesById = [];
    public readonly Dictionary<string, string> AnchorToNode = [];
    public readonly Dictionary<string, string> AnchorTypes = [];
    public readonly List<string> RootIds = [];
    public readonly HashSet<string> RemovedIds = []; // what an instance in this file took out of its prefab
    public Dictionary<string, InstanceClone>? InstanceClones;

    public SceneNode Get(string id) => NodesById[id];
    public SceneNode? TryGet(string? id) => id != null && NodesById.TryGetValue(id, out SceneNode? n) ? n : null;
    public int Count => NodeOrder.Count;

    public void Add(SceneNode node)
    {
        NodeOrder.Add(node.Id);
        NodesById[node.Id] = node;
    }

    // Takes the nodes back out that were added after the first `count`.
    public void RemoveNodesFrom(int count)
    {
        for (int i = count; i < NodeOrder.Count; ++i) NodesById.Remove(NodeOrder[i]);
        NodeOrder.RemoveRange(count, NodeOrder.Count - count);
    }

    // The names from the root of the scene down to the object.
    public string ObjectPath(string id)
    {
        var names = new List<string>();
        for (string? cur = id; cur != null; cur = Get(cur).Father)
            names.Insert(0, Get(cur).Name.Length > 0 ? Get(cur).Name : "Unnamed");
        return string.Join("/", names);
    }

    public IEnumerable<SceneNode> Nodes()
    {
        foreach (string id in NodeOrder) yield return NodesById[id];
    }
}

internal sealed class InstanceClone
{
    public required string SourceGuid;
    public required FileStructure Sub;
    public required Dictionary<string, string> Map; // sub node id -> clone id
    public required Dictionary<LodSourceGroup, LodSourceGroup> GroupClones;
    public required string RootCloneId;
    public string? BoneId; // the node for the objects on a bone that no file lists
    public bool HasOtherIds; // an entry of the file shows that its ids do not follow NestedId
}
