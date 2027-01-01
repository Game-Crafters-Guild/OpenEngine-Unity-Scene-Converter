using System.Text.RegularExpressions;
using System.Numerics;

namespace GameEngine.UnityConverter;

/// Unity scene/prefab structure building — port of buildFileStructure,
/// expandPrefabInstance and applyModification, including the FBX sub-part
/// split and the stripped-doc alias resolution passes.
internal static class SceneStructure
{
    public static readonly HashSet<string> kWanted =
        ["1", "4", "224", "23", "33", "1001", "108", "205", "199", "114", "104", "43", "21", "28", .. SkippedComponents.kReports.Keys];
    public static readonly Dictionary<string, string> kBuiltinMeshes = new()
    {
        ["10202"] = "Cube",
        ["10207"] = "Sphere",
        ["10208"] = "Capsule",
        ["10209"] = "Plane",
    };
    private static readonly Dictionary<string, string> kUnsupportedBuiltinMeshes = new() { ["10206"] = "Cylinder", ["10210"] = "Quad" };
    public static readonly HashSet<string> kBuiltinGuids =
        ["0000000000000000e000000000000000", "0000000000000000f000000000000000"];

    internal static void AssignMeshReference(SceneNode node, YamlMap? reference, FileStructure? scope = null)
    {
        node.MeshRef = null;
        node.MeshName = null;
        node.MeshPrimitive = null;
        string fileId = OrDefaultString(reference?["fileID"], "0");
        if (fileId is "" or "0") return;
        if (!Regex.IsMatch(fileId, @"^-?[0-9]+$")) throw new InvalidDataException($"Invalid MeshFilter fileID: {fileId}");
        string guid = OrDefaultString(reference?["guid"], "").ToLowerInvariant();
        if (guid == "" && scope?.Documents.ContainsKey(fileId) == true)
            node.MeshRef = LodSource.Reference(reference, scope, "43");
        else if (guid == "" || kBuiltinGuids.Contains(guid))
        {
            if (!kBuiltinMeshes.TryGetValue(fileId, out string? primitive)) throw new InvalidDataException($"Unsupported builtin MeshFilter reference: {kUnsupportedBuiltinMeshes.GetValueOrDefault(fileId, fileId)}");
            node.MeshPrimitive = primitive;
        }
        else
        {
            if (!Regex.IsMatch(guid, "^[0-9a-f]{32}$")) throw new InvalidDataException($"Invalid MeshFilter GUID: {guid}");
            node.MeshRef = new UnityObjectReference(guid, fileId);
        }
    }

    // A reference that cannot be converted leaves the object without a mesh, never with the mesh that it had before.
    private static void BindMesh(SceneNode node, YamlMap? reference, FileStructure st)
    {
        node.Problems.RemoveAll(p => p.Kind == "mesh.leftOut");
        try
        {
            AssignMeshReference(node, reference, st);
        }
        catch (InvalidDataException err)
        {
            node.Problems.Add(("mesh.leftOut", err.Message));
        }
    }

    internal static void RemoveMesh(SceneNode node)
    {
        node.MeshRef = null;
        node.MeshPrimitive = null;
        node.Problems.RemoveAll(p => p.Kind == "mesh.leftOut");
    }

    // Unity's LightType: 0 spot, 1 directional, 2 point, 3 area, 4 disc. A light of another type has no counterpart yet.
    private static string? LightType(object? raw) => (raw != null ? Js.ToJsString(raw) : "1") switch
    {
        "1" => "directional",
        "2" => "point",
        _ => null,
    };

    private static UnityObjectReference? MaterialReference(SceneNode node, YamlMap? reference, int slot, FileStructure st)
    {
        try
        {
            return LodSource.Reference(reference, st, "21");
        }
        catch (InvalidDataException err)
        {
            node.Problems.Add(("material.leftOut", $"slot {slot}: {err.Message}"));
            return null;
        }
    }

    public static double AsNum(object? v, double dflt)
    {
        double f = Js.ParseFloat(v as string ?? (v is double d ? Js.NumberToString(d) : null));
        return double.IsFinite(f) ? f : dflt;
    }

    public static bool Truthy01(object? v) =>
        !(v is string s && (s == "0" || s == "") || v is double d && d == 0 || v == null);

    // JS `v || dflt` string coalescing (falsy: undefined/null/'').
    private static string OrDefaultString(object? v, string dflt) => v switch
    {
        null => dflt,
        string s => s.Length > 0 ? s : dflt,
        _ => Js.ToJsString(v),
    };

    // Plain JS truthiness for YAML values (falsy: null/undefined/'').
    private static bool Truthy01Loose(object? v) =>
        v != null && !(v is string s && s.Length == 0);

    public static void ReadTrs(SceneNode node, YamlMap t)
    {
        YamlMap p = t.Map("m_LocalPosition") ?? new YamlMap();
        YamlMap r = t.Map("m_LocalRotation") ?? new YamlMap();
        YamlMap s = t.Map("m_LocalScale") ?? new YamlMap();
        node.Pos = [AsNum(p["x"], 0), AsNum(p["y"], 0), AsNum(p["z"], 0)];
        node.Rot = [AsNum(r["x"], 0), AsNum(r["y"], 0), AsNum(r["z"], 0), AsNum(r["w"], 1)];
        node.Scale = [AsNum(s["x"], 1), AsNum(s["y"], 1), AsNum(s["z"], 1)];
    }

    // Parse Unity RenderSettings and classify the scene as day/night.
    public static RenderSettingsInfo ParseRenderSettings(YamlMap d)
    {
        double[]? Col(object? c) => c is YamlMap m
            ? [AsNum(m["r"], 0), AsNum(m["g"], 0), AsNum(m["b"], 0)] : null;
        double[]? sky = Col(d["m_AmbientSkyColor"]);
        double Lum(double[]? c) => c != null ? 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] : 1.0;
        bool fogEnabled = Truthy01(d["m_Fog"]);
        YamlMap? skyboxMat = d.Map("m_SkyboxMaterial");
        string? skyboxGuid = skyboxMat != null && Truthy01Loose(skyboxMat["guid"])
            ? Js.ToJsString(skyboxMat["guid"]).ToLowerInvariant() : null;
        return new RenderSettingsInfo
        {
            FogEnabled = fogEnabled,
            FogColor = Col(d["m_FogColor"]),
            FogMode = Js.ParseInt(OrDefaultString(d["m_FogMode"], "1"), 10),
            FogStart = AsNum(d["m_LinearFogStart"], 0),
            FogEnd = AsNum(d["m_LinearFogEnd"], 300),
            FogDensity = AsNum(d["m_FogDensity"], 0.01),
            AmbientMode = Js.ParseInt(OrDefaultString(d["m_AmbientMode"], "0"), 10),
            AmbientSky = sky,
            AmbientEquator = Col(d["m_AmbientEquatorColor"]),
            AmbientGround = Col(d["m_AmbientGroundColor"]),
            SkyboxGuid = skyboxGuid,
            IsNight = fogEnabled && Lum(sky) < 0.6,
        };
    }


    // Build the node structure of a Unity YAML file (scene or prefab).
    public static FileStructure? BuildFileStructure(Ctx ctx, string unityGuid, List<string> stack)
    {
        unityGuid = unityGuid.ToLowerInvariant();
        if (ctx.StructureCache.TryGetValue(unityGuid, out FileStructure? cachedSt)) return cachedSt;

        PkgEntry? pkgEntry = ctx.PkgGet(unityGuid);
        if (pkgEntry == null) return null;
        string assetPath = pkgEntry.AssetPath;
        string ext = Js.PathExtname(assetPath).ToLowerInvariant();

        if (ext == ".fbx")
        {
            string stem = Js.PathBasename(assetPath, Js.PathExtname(assetPath));
            SceneNode root = SceneNode.Make(stem);
            root.ModelPart = ModelPart.Root;
            var fbxSt = new FileStructure { IsFbx = true, SourceGuid = unityGuid };
            fbxSt.Add(root);
            fbxSt.RootIds.Add(root.Id);
            FbxScanner.Scan scan = FbxScanner.ScanFbxMeshNodes(pkgEntry);
            List<FbxScanner.MeshNode> meshes = scan.Meshes;
            List<FbxScanner.ModelObject> objects = scan.Objects ?? [];
            fbxSt.IsSkinnedModel = scan.IsSkinned;
            // Each object of the file has a node. A single object at the top is the root itself.
            FbxScanner.ModelObject? top = RootObject(objects, ReadModelIds(pkgEntry).KeepsTop);
            Dictionary<string, SceneNode> nodeOf = objects.ToDictionary(o => o.Id, o => o == top ? root : SceneNode.Make(o.Name));
            foreach (FbxScanner.ModelObject o in objects)
            {
                SceneNode node = nodeOf[o.Id];
                (node.Pos, node.Rot, node.Scale) = ([.. o.Place.Pos], [.. o.Place.Rot], [.. o.Place.Scale]);
                if (node == root) continue;
                node.ModelPart = ModelPart.Part;
                // The file does not say which of the objects without a mesh are bones.
                node.IsBone = scan.IsSkinned && !o.HasMesh;
                SceneNode parent = o.Parent != null ? nodeOf[o.Parent] : root;
                node.Father = parent.Id;
                node.Order = fbxSt.Count;
                parent.Children.Add(node.Id);
                fbxSt.Add(node);
            }
            Dictionary<string, string> levelOf = LaterLevelsOf(meshes);
            List<FbxScanner.MeshNode> shown = meshes.FindAll(mesh => !levelOf.ContainsKey(mesh.Id) && !FbxScanner.kFbxColliderRe.IsMatch(mesh.Name));
            if (shown.Count == 0) shown = [.. meshes.Where(mesh => mesh.Name == stem).Concat(meshes).Take(1)];
            // Name of a mesh -> the first geometry with it, which the engine takes for the name.
            var geometryOf = new Dictionary<string, string>();
            foreach (FbxScanner.MeshNode mesh in meshes) geometryOf.TryAdd(mesh.MeshName, mesh.Geometry);
            foreach (FbxScanner.MeshNode mesh in shown)
            {
                SceneNode node = nodeOf[mesh.Id];
                node.MeshRef = new UnityObjectReference(unityGuid, null);
                node.MeshName = mesh.MeshName;
                if (mesh.IsSkinned)
                {
                    node.MarkSkinned();
                }
                else if (geometryOf[mesh.MeshName] != mesh.Geometry)
                {
                    node.MeshRef = null;
                    node.Problems.Add(("mesh.leftOut", "another mesh of the model has the same name, and only the first one is converted"));
                }
                if (node != root && node is { MeshRef: not null, Skinned: false }) G.Stats.FbxSubPartNodes++;
            }
            if (meshes.Count == 0)
            {
                if (scan.IsSkinned) root.MarkSkinned();
                else if (scan.HasAllMeshes) root.Problems.Add(("mesh.leftOut", "the model file has no mesh"));
                else (root.MeshRef, root.MeshName) = (new UnityObjectReference(unityGuid, null), stem);
            }
            fbxSt.SoleMeshId = shown.Count > 1 ? null : shown.Count == 1 ? nodeOf[shown[0].Id].Id : root.Id;
            HashSet<string> shownIds = [.. shown.Select(mesh => mesh.Id)];
            IndexModelIds(fbxSt, pkgEntry, scan.Objects,
                o => (nodeOf[o.Id].Id, shownIds.Contains(o.Id), levelOf.TryGetValue(o.Id, out string? first) ? nodeOf[first].Id : null));
            ctx.StructureCache[unityGuid] = fbxSt;
            return fbxSt;
        }
        if (ext != ".prefab" && ext != ".unity")
        {
            // JS caches nothing on this branch (early return before set).
            return null;
        }

        string text = LeftOutParts.ReadAsset(pkgEntry);
        var anchors = new HashSet<string>();
        List<UnityYamlDoc> docs = UnityYaml.Parse(text, kWanted).FindAll(d =>
        {
            if (anchors.Add(d.Anchor)) return true;
            LeftOutParts.Note("prefab.reference", assetPath, $"Duplicate Unity document identity {d.Anchor}");
            return false;
        });

        if (ext == ".unity" && ctx.RenderSettings == null)
        {
            UnityYamlDoc? rs = docs.FirstOrDefault(d => d.ClassId == "104" && d.Data != null);
            if (rs != null) ctx.RenderSettings = ParseRenderSettings(rs.Data!);
        }

        if (ext == ".unity" && ctx.VolumeOverrides == null)
        {
            (double Prio, string Prof, string? Owner)? best = null;
            foreach (UnityYamlDoc d in docs)
            {
                if (d.ClassId != "114" || d.Data == null) continue;
                YamlMap? scr = d.Data.Map("m_Script");
                if (scr == null || Js.ToJsString(scr["guid"]).ToLowerInvariant() != VolumeProfiles.kUrpVolumeScriptGuid) continue;
                if (!Truthy01(d.Data["m_Enabled"]) || !Truthy01(d.Data["m_IsGlobal"])) continue;
                double prio = AsNum(d.Data["priority"], 0);
                YamlMap? sharedProfile = d.Data.Map("sharedProfile");
                string? prof = sharedProfile?.Str("guid") is string pg && pg.Length > 0
                    ? Js.ToJsString(sharedProfile["guid"]).ToLowerInvariant() : null;
                if (prof == null) continue;
                if (best == null || prio >= best.Value.Prio) best = (prio, prof, d.Data.Map("m_GameObject")?.Str("fileID"));
            }
            if (best != null)
            {
                (double _, string profile, string? ownerId) = best.Value;
                PkgEntry? entry = ctx.PkgGet(profile);
                object? owner = docs.FirstOrDefault(d => d.ClassId == "1" && d.Anchor == ownerId)?.Data?["m_Name"];
                ctx.VolumeOverrides = LeftOutParts.ConvertOrLeaveOut(ctx, profile, "volume.leftOut",
                    entry?.AssetPath ?? (owner != null ? Js.ToJsString(owner) : assetPath), () =>
                {
                    if (entry == null) throw new InvalidDataException($"the package does not have the volume profile {profile}");
                    string profileText = LeftOutParts.ReadAsset(entry);
                    if (!kVolumeDocRe.IsMatch(profileText)) throw new InvalidDataException("the file holds no volume profile");
                    return VolumeProfiles.ParseVolumeProfile(profileText);
                });
                if (ctx.Verbose && ctx.VolumeOverrides != null)
                {
                    G.LogInfo($"volume profile: {Js.PathBasename(entry!.AssetPath)} -> "
                        + string.Join(", ", ctx.VolumeOverrides.Keys));
                }
            }
        }

        var st = new FileStructure { IsFbx = false, SourceGuid = unityGuid, Documents = LodSource.IndexDocuments(docs) };
        var goToNode = new Dictionary<string, string>();
        int order = 0;

        // Pass 1: real transforms -> nodes.
        foreach (UnityYamlDoc d in docs)
        {
            if (d.ClassId != "4" || d.Stripped || d.Data == null) continue;
            SceneNode node = SceneNode.Make("");
            node.Order = order++;
            ReadTrs(node, d.Data);
            string? fatherAnchor = d.Data.Map("m_Father")?.Str("fileID");
            node.FatherAnchor = string.IsNullOrEmpty(fatherAnchor) ? "0" : fatherAnchor;
            st.Add(node);
            st.AnchorToNode[d.Anchor] = node.Id;
            string? go = d.Data.Map("m_GameObject")?.Str("fileID");
            if (!string.IsNullOrEmpty(go) && go != "0")
            {
                st.AnchorToNode[go] = node.Id;
                goToNode[go] = node.Id;
            }
        }

        // Pass 2: real GameObjects -> name/active.
        foreach (UnityYamlDoc d in docs)
        {
            if (d.ClassId != "1" || d.Stripped || d.Data == null) continue;
            string? nid = goToNode.GetValueOrDefault(d.Anchor);
            if (nid == null) continue;
            SceneNode node = st.Get(nid);
            node.Name = d.Data.Has("m_Name") && d.Data["m_Name"] != null ? Js.ToJsString(d.Data["m_Name"]) : "";
            node.Active = Truthy01(d.Data["m_IsActive"]);
        }

        // Pass 2.5: index stripped docs per instance.
        var strippedByInstance = new Dictionary<string, (List<string> T4, List<string> T1)>();
        foreach (UnityYamlDoc d in docs)
        {
            if (!d.Stripped || (d.ClassId != "4" && d.ClassId != "1") || d.Data == null) continue;
            string? inst = d.Data.Map("m_PrefabInstance")?.Str("fileID");
            string? corr = d.Data.Map("m_CorrespondingSourceObject")?.Str("fileID");
            if (string.IsNullOrEmpty(inst) || string.IsNullOrEmpty(corr)) continue;
            if (!strippedByInstance.TryGetValue(inst, out (List<string> T4, List<string> T1) refs))
            {
                refs = ([], []);
                strippedByInstance[inst] = refs;
            }
            (d.ClassId == "4" ? refs.T4 : refs.T1).Add(corr);
        }

        // Pass 3: nested prefab instances.
        foreach (UnityYamlDoc d in docs)
        {
            if (d.ClassId != "1001" || d.Data == null) continue;
            var newStack = new List<string>(stack) { unityGuid };
            (List<string> T4, List<string> T1)? refs =
                strippedByInstance.TryGetValue(d.Anchor, out (List<string> T4, List<string> T1) r) ? r : null;
            int nodeCount = st.Count, groupCount = st.LodGroups.Count;
            try
            {
                ExpandPrefabInstance(ctx, st, d, newStack, refs);
            }
            catch (Exception err) when (LeftOutParts.IsBadPart(err))
            {
                LeftOutParts.Note("prefab.leftOut", $"{assetPath}: {InstanceName(ctx, d)}", LeftOutParts.ReasonOf(err), $"{assetPath}/{d.Anchor}");
                st.RemoveNodesFrom(nodeCount);
                st.LodGroups.RemoveRange(groupCount, st.LodGroups.Count - groupCount);
            }
        }

        // Pass 4: stripped objects/components alias into expanded instance clones.
        foreach (UnityYamlDoc d in docs)
        {
            if (!d.Stripped || (d.ClassId is not ("4" or "1" or "23" or "33" or "108" or "114" or "205") && !SkippedComponents.Contains(d.ClassId))) continue;
            if (d.Data == null) continue;
            string? instAnchor = d.Data.Map("m_PrefabInstance")?.Str("fileID");
            string? corr = d.Data.Map("m_CorrespondingSourceObject")?.Str("fileID");
            InstanceClone? inst = instAnchor != null ? st.InstanceClones?.GetValueOrDefault(instAnchor) : null;
            if (inst == null) continue;
            if (d.Data.Map("m_CorrespondingSourceObject")?.Str("guid")?.ToLowerInvariant() != inst.SourceGuid)
            {
                LeftOutParts.Note("prefab.reference", assetPath, $"Stripped object {d.Anchor} names a foreign source prefab");
                continue;
            }
            if (d.ClassId == "205")
            {
                LodSourceGroup? sourceGroup = corr != null ? inst.Sub.AnchorToLodGroup.GetValueOrDefault(corr) : null;
                if (sourceGroup != null && inst.GroupClones.TryGetValue(sourceGroup, out LodSourceGroup? cloneGroup))
                    st.AnchorToLodGroup[d.Anchor] = cloneGroup;
                else
                    LeftOutParts.Note("lodGroup.leftOut", assetPath, $"Unresolved stripped LODGroup {d.Anchor}");
                continue;
            }
            var (subNodeId, _, _, withoutNode) = TargetOf(inst.Sub, corr);
            bool component = d.ClassId is not ("4" or "1");
            string? cloneId = subNodeId != null ? inst.Map.GetValueOrDefault(subNodeId) : null;
            // An object that no file lists. The bones of a skinned model can be such objects.
            if (cloneId == null && !component)
                cloneId = withoutNode == null && inst.Sub is { IsSkinnedModel: true, IsRootListed: true } ? BoneNode(st, inst) : inst.RootCloneId;
            if (cloneId == null && inst.Sub is { IsFbx: true, SoleMeshId: { } soleMeshId })
                cloneId = IsModelRenderer(d.ClassId) ? inst.Map.GetValueOrDefault(soleMeshId) : inst.RootCloneId;
            if (cloneId != null) st.AnchorToNode[d.Anchor] = cloneId;
        }

        // Pass 5: real mesh filters / renderers.
        foreach (UnityYamlDoc d in docs)
        {
            if (d.Data == null || d.Stripped) continue;
            string? go = d.Data.Map("m_GameObject")?.Str("fileID");
            string? nid = go != null && go.Length > 0 ? st.AnchorToNode.GetValueOrDefault(go) : null;
            if (d.ClassId == "33")
            {
                if (nid == null) continue;
                SceneNode? node = st.TryGet(nid);
                if (node == null) continue;
                BindMesh(node, d.Data.Map("m_Mesh"), st);
                st.AnchorToNode[d.Anchor] = nid;
            }
            else if (d.ClassId == "23")
            {
                if (nid == null) continue;
                SceneNode? node = st.TryGet(nid);
                if (node == null) continue;
                node.RendererEnabled = Truthy01(d.Data["m_Enabled"]);
                node.CastMode = AsNum(d.Data["m_CastShadows"], 0);
                node.ReceiveShadows = Truthy01(d.Data["m_ReceiveShadows"]);
                if (d.Data["m_Materials"] is YamlList mats && mats.Count > 0)
                {
                    node.MaterialRefs = [.. mats.Select((m, slot) => MaterialReference(node, m as YamlMap, slot, st))];
                    if (node.MaterialRefs.Count > 1)
                        node.MatCount = node.MaterialRefs.Count;
                }
                st.AnchorToNode[d.Anchor] = nid;
            }
            else if (d.ClassId == "108")
            {
                string? type = LightType(d.Data["m_Type"]);
                SceneNode? node = nid != null ? st.TryGet(nid) : null;
                // A light of another type keeps its values: an instance can change the type.
                if (node != null)
                {
                    YamlMap col = d.Data.Map("m_Color") ?? new YamlMap();
                    object? shadowType = d.Data.Map("m_Shadows")?["m_Type"];
                    node.Light = new LightInfo
                    {
                        Type = type,
                        Color = [AsNum(col["r"], 1), AsNum(col["g"], 1), AsNum(col["b"], 1)],
                        Intensity = AsNum(d.Data["m_Intensity"], 1),
                        Range = AsNum(d.Data["m_Range"], 10),
                        Shadows = Truthy01(shadowType),
                        Enabled = Truthy01(d.Data["m_Enabled"]),
                    };
                    st.AnchorToNode[d.Anchor] = nid!;
                }
            }
            else if (d.ClassId == "114")
            {
                object? tier = d.Data["m_AdditionalLightsShadowResolutionTier"];
                if (d.Data.Has("m_AdditionalLightsShadowResolutionTier") && nid != null)
                {
                    SceneNode? node = st.TryGet(nid);
                    if (node != null)
                    {
                        double v = AsNum(tier, double.NaN);
                        node.UrpShadowTier = double.IsNaN(v) ? null : v;
                    }
                    st.AnchorToNode[d.Anchor] = nid;
                }
                // The scripts of the render pipeline are not files of the package.
                PkgEntry? script = ctx.PkgGet((d.Data.Map("m_Script")?.Str("guid") ?? "").ToLowerInvariant());
                if (script != null && Truthy01(d.Data["m_Enabled"]) && nid != null)
                    st.TryGet(nid)?.Problems.Add(("script.leftOut", $"the script {Path.GetFileName(script.AssetPath)} is not converted"));
            }
            else if (d.ClassId == "205")
            {
                G.Stats.LodGroups++;
            }
            else if (SkippedComponents.Contains(d.ClassId))
            {
                SceneNode? node = nid != null ? st.TryGet(nid) : null;
                if (node != null)
                {
                    // A particle system has no switch of its own.
                    bool isOn = !d.Data.Has("m_Enabled") || Truthy01(d.Data["m_Enabled"]);
                    if (d.ClassId == "137") node.MarkSkinned(isOn);
                    else node.SkippedComponents[d.ClassId] = isOn;
                    st.AnchorToNode[d.Anchor] = nid!;
                }
            }
        }

        foreach (UnityYamlDoc d in docs)
            if (st.AnchorToNode.ContainsKey(d.Anchor)) st.AnchorTypes[d.Anchor] = d.ClassId;
        IndexNestedComponentAliases(st, docs, reason => LeftOutParts.Note("prefab.reference", assetPath, reason));
        LodSource.ReadGroups(st, docs, (owner, err) =>
        {
            if (owner != null) owner.Problems.Add(("lodGroup.leftOut", err.Message));
            else LeftOutParts.Note("lodGroup.leftOut", assetPath, err.Message);
        });

        // Pass 6: resolve father links.
        foreach (SceneNode node in st.Nodes())
        {
            if (node.Father != null) continue;
            string fa = node.FatherAnchor;
            if (string.IsNullOrEmpty(fa) || fa == "0")
            {
                node.Father = "ROOT";
                continue;
            }
            string? pid = st.AnchorToNode.GetValueOrDefault(fa);
            if (pid != null && pid != node.Id)
            {
                node.Father = pid;
            }
            else
            {
                node.Father = "ROOT";
                G.Stats.UnresolvedFatherLinks++;
            }
        }
        BreakFatherLoops(st, assetPath);
        foreach (SceneNode node in st.Nodes())
        {
            if (node.Father == "ROOT")
            {
                node.Father = null;
                st.RootIds.Add(node.Id);
            }
            else
            {
                st.Get(node.Father!).Children.Add(node.Id);
            }
        }
        var sortedRoots = st.RootIds.OrderBy(id => st.Get(id).Order).ToList();
        st.RootIds.Clear();
        st.RootIds.AddRange(sortedRoots);
        foreach (SceneNode node in st.Nodes())
        {
            var sorted = node.Children.OrderBy(id => st.Get(id).Order).ToList();
            node.Children.Clear();
            node.Children.AddRange(sorted);
            node.MeshName ??= node.Name;
        }

        ctx.StructureCache[unityGuid] = st;
        return st;
    }

    // The node of a bone that no file lists, for the objects that the file attaches to it.
    private static string BoneNode(FileStructure st, InstanceClone inst)
    {
        if (inst.BoneId != null) return inst.BoneId;
        SceneNode node = SceneNode.Make("Bone");
        node.IsBone = true;
        node.Father = inst.RootCloneId;
        node.Order = st.Count;
        st.Add(node);
        return inst.BoneId = node.Id;
    }

    // Objects that are above each other in a circle hang below no root. The first one that is found becomes a root.
    private static void BreakFatherLoops(FileStructure st, string assetPath)
    {
        var walkOf = new Dictionary<SceneNode, SceneNode>(); // node -> the node whose walk to the root came through it first
        foreach (SceneNode node in st.Nodes())
        {
            SceneNode? cur = node;
            while (cur != null && walkOf.TryAdd(cur, node)) cur = st.TryGet(cur.Father);
            if (cur == null || walkOf[cur] != node) continue;
            cur.Father = "ROOT";
            LeftOutParts.Note("prefab.reference", assetPath,
                $"The object {(cur.Name.Length > 0 ? cur.Name : "Unnamed")} is above itself, so it has no parent now");
        }
    }

    private static readonly HashSet<string> kTrsProps =
    [
        "m_LocalPosition.x", "m_LocalPosition.y", "m_LocalPosition.z",
        "m_LocalRotation.x", "m_LocalRotation.y", "m_LocalRotation.z", "m_LocalRotation.w",
        "m_LocalScale.x", "m_LocalScale.y", "m_LocalScale.z",
    ];
    // The other changes that ApplyModification takes.
    private static readonly HashSet<string> kRendererProps = ["m_Enabled", "m_CastShadows", "m_ReceiveShadows"];
    private static readonly HashSet<string> kObjectProps = ["m_Name", "m_IsActive", .. kRendererProps];
    private static readonly Regex kVolumeDocRe = new("^--- !u!114 ", RegexOptions.Multiline | RegexOptions.Compiled);

    private static readonly Dictionary<string, string> kModelClasses = new()
    {
        ["1"] = "GameObject", ["4"] = "Transform", ["23"] = "MeshRenderer", ["33"] = "MeshFilter", ["137"] = "SkinnedMeshRenderer",
        ["20"] = "Camera", ["64"] = "MeshCollider", ["95"] = "Animator", ["108"] = "Light", ["111"] = "Animation", ["205"] = "LODGroup",
    };
    private static bool IsModelRenderer(string type) => type is "23" or "33" or "137";
    // Components that have no node here.
    private static readonly string[] kOtherModelClasses = ["20", "64", "95", "108", "111", "205"];

    // The id of an object of a model of the newer kind (fileIdsGeneration 2), or of a component of it. `objectPath` has a
    // slash before each name, and is empty for the root.
    private static string ModelObjectId(string type, string objectPath) =>
        XxHash64.Of($"Type:{kModelClasses[type]}->//RootNode/root{objectPath}{(type == "1" ? "" : $"/{kModelClasses[type]}")}0");

    // `100002: Lid`, or since 2019 `1: 100002` with `second: Lid` in the next line.
    private static readonly Regex kModelIdRe = new(@"^ +([0-9]+): (?:(-?[0-9]+)\r?\n +second: )?(.*)$", RegexOptions.Multiline | RegexOptions.Compiled);
    private static readonly Regex kNewerModelIdsRe = new(@"^ +fileIdsGeneration: 2\r?$", RegexOptions.Multiline | RegexOptions.Compiled);
    private static readonly Regex kKeepsTopRe = new(@"^ +preserveHierarchy: 1\r?$", RegexOptions.Multiline | RegexOptions.Compiled);
    private static readonly Regex kLevelRe = new("^(.+)_LOD([0-9]+)$", RegexOptions.Compiled | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    // The meshes of a model that are a later level of another one: id -> id of the mesh with the first level. The import of
    // the engine puts the levels of a mesh into one mesh.
    private static Dictionary<string, string> LaterLevelsOf(List<FbxScanner.MeshNode> meshes)
    {
        List<(string Id, string Base, double Level)> levels = [.. meshes.Select(mesh => kLevelRe.Match(mesh.Name) is { Success: true } match
            ? (mesh.Id, match.Groups[1].Value.ToLowerInvariant(), double.Parse(match.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture))
            : (mesh.Id, mesh.Name.ToLowerInvariant(), -1.0))];
        var first = new Dictionary<string, (string Id, double Level)>();
        foreach (var (id, baseName, level) in levels)
            if (!first.TryGetValue(baseName, out var known) || known.Level > level) first[baseName] = (id, level);
        return levels.Where(mesh => mesh.Level > first[mesh.Base].Level).ToDictionary(mesh => mesh.Id, mesh => first[mesh.Base].Id);
    }

    // The ids that an older model lists in its import settings. The class is in an id of that kind. HasNewerIds is set
    // for a model of the newer kind, whose ids are hashes, and KeepsTop for one that keeps a single object at the top
    // below the root.
    internal static (List<(string Id, string Type, string Name)> Ids, bool HasNewerIds, bool KeepsTop) ReadModelIds(PkgEntry entry)
    {
        string settingsFile = Js.PathJoin(entry.Dir, "asset.meta");
        string settings = File.Exists(settingsFile) ? Js.ReadFileUtf8(settingsFile) : "";
        var ids = new List<(string Id, string Type, string Name)>();
        foreach (Match match in kModelIdRe.Matches(settings))
        {
            string first = match.Groups[1].Value, name = match.Groups[3].Value.Trim();
            ids.Add(match.Groups[2].Success ? (match.Groups[2].Value, first, name) : (first, first.Length > 5 ? first[..^5] : "", name));
        }
        return (ids, kNewerModelIdsRe.IsMatch(settings), kKeepsTopRe.IsMatch(settings));
    }

    private static FbxScanner.ModelObject? RootObject(List<FbxScanner.ModelObject> objects, bool keepsTop) =>
        !keepsTop && objects.FindAll(o => o.Parent == null) is [var only] ? only : null;

    // The path of each object of a model below the root: a single object at the top is the root itself, unless the import
    // settings keep it. An object whose path another one has too is not in the result: its id is not known.
    private static Dictionary<string, string> ModelObjectPaths(List<FbxScanner.ModelObject> objects, bool keepsTop)
    {
        Dictionary<string, FbxScanner.ModelObject> byId = objects.ToDictionary(o => o.Id);
        var paths = new Dictionary<string, string>();
        if (RootObject(objects, keepsTop) is { } top) paths[top.Id] = "";
        string PathOf(FbxScanner.ModelObject o)
        {
            if (!paths.TryGetValue(o.Id, out string? known)) paths[o.Id] = known = $"{(o.Parent != null ? PathOf(byId[o.Parent]) : "")}/{o.Name}";
            return known;
        }
        return objects.GroupBy(PathOf).Where(same => same.Count() == 1).ToDictionary(same => same.First().Id, same => same.Key);
    }

    // The nodes of the ids that a model gives to its objects, and the names of the components that have no node. An older
    // model lists its ids. A newer one does not, and its ids come from `objects`; without them only the ids at the root
    // are known. `partOf` gives the node of an object. IsShown is set for a mesh that is not a later level or a collider.
    private static void IndexModelIds(FileStructure st, PkgEntry entry, List<FbxScanner.ModelObject>? objects,
        Func<FbxScanner.ModelObject, (string NodeId, bool IsShown, string? LevelOf)> partOf)
    {
        var (ids, hasNewerIds, keepsTop) = ReadModelIds(entry);
        string rootId = st.RootIds[0];
        Dictionary<string, string>? paths = hasNewerIds && objects != null ? ModelObjectPaths(objects, keepsTop) : null;
        st.HasPartIds = paths != null;
        st.HasAllIds = paths != null && paths.Count == objects!.Count;
        st.IsRootListed = hasNewerIds;
        foreach (string type in new[] { "1", "4" }) Index(ModelObjectId(type, ""), type, rootId);
        if (paths == null) Index(ModelObjectId("23", ""), "23", st.SoleMeshId ?? rootId);
        foreach ((string id, string type, string name) in ids)
        {
            if (name == "//RootNode")
            {
                st.IsRootListed = true;
                if (IsModelRenderer(type) || type is "1" or "4") Index(id, type, rootId);
                continue;
            }
            List<FbxScanner.ModelObject> named = (objects ?? []).FindAll(o => o.Name == name && (o.HasMesh || !IsModelRenderer(type)));
            if (kModelClasses.ContainsKey(type)) IndexObject(id, type, name, named.Count == 1 ? named[0] : null);
        }
        if (paths == null) return;
        // The file does not say which other components an object has, so each one can have all of them.
        foreach (string type in kOtherModelClasses) IndexObject(ModelObjectId(type, ""), type, st.Get(rootId).Name, null);
        foreach (FbxScanner.ModelObject o in objects!)
        {
            if (!paths.TryGetValue(o.Id, out string? objectPath)) continue;
            string[] types = [.. objectPath.Length > 0 ? ["1", "4", .. kOtherModelClasses] : Array.Empty<string>(), .. o.HasMesh ? new[] { "23", "33", "137" } : []];
            foreach (string type in types) IndexObject(ModelObjectId(type, objectPath), type, o.Name, o);
        }

        void IndexObject(string id, string type, string name, FbxScanner.ModelObject? o)
        {
            var part = o != null ? partOf(o) : default;
            if (o != null && (type is "1" or "4" || (IsModelRenderer(type) && part.IsShown))) Index(id, type, part.NodeId);
            else st.ObjectsWithoutNode[id] = new ModelObjectWithoutNode(name, type, IsModelRenderer(type) ? part.LevelOf : null);
        }

        void Index(string id, string type, string nodeId)
        {
            st.AnchorToNode[id] = nodeId;
            st.AnchorTypes[id] = type;
        }
    }

    // The id of an object of a nested prefab in the file that nests it, and back: the operation is its own inverse.
    private static string NestedId(string source, string instance) =>
        ((BigInteger.Parse(source) ^ BigInteger.Parse(instance)) & ((BigInteger.One << 63) - 1)).ToString(System.Globalization.CultureInfo.InvariantCulture);

    private static readonly Regex kFileIdRe = new(@"^-?[0-9]+$", RegexOptions.Compiled);

    // NestedId drops the sign of a source id, so a nested id names one of two.
    private static string NegativeId(string fileId) =>
        (BigInteger.Parse(fileId) - (BigInteger.One << 63)).ToString(System.Globalization.CultureInfo.InvariantCulture);

    // The document of a target, in the file itself or in a prefab nested in it; null when no file lists it.
    private static UnityYamlDoc? FindDocument(FileStructure st, string? fileId)
    {
        if (fileId == null || !kFileIdRe.IsMatch(fileId)) return null;
        UnityYamlDoc? own = st.Documents.GetValueOrDefault(fileId) ?? st.Documents.GetValueOrDefault(NegativeId(fileId));
        if (own != null) return own;
        foreach (var (instanceId, inst) in st.InstanceClones ?? [])
            if (FindDocument(inst.Sub, NestedId(fileId, instanceId)) is { } nested)
                return nested;
        return null;
    }

    // The node and the class of a target, in the file itself or in a prefab nested in it. Removed is set when an instance
    // in between took the target out: a change of it has no effect. Object is an object of a model without a node. Empty
    // when no file lists the target.
    private static (string? NodeId, string? Type, bool Removed, ModelObjectWithoutNode? Object) TargetOf(FileStructure st, string? fileId)
    {
        if (fileId == null || !kFileIdRe.IsMatch(fileId)) return default;
        foreach (string id in new[] { fileId, NegativeId(fileId) })
        {
            if (st.RemovedIds.Contains(id)) return (null, null, true, null);
            if (st.AnchorToNode.TryGetValue(id, out string? nodeId)) return (nodeId, st.AnchorTypes.GetValueOrDefault(id), false, null);
            if (st.ObjectsWithoutNode.TryGetValue(id, out ModelObjectWithoutNode? withoutNode)) return (null, null, false, withoutNode);
        }
        foreach (var (instanceId, inst) in st.InstanceClones ?? [])
        {
            if (inst.HasOtherIds) continue;
            var nested = TargetOf(inst.Sub, NestedId(fileId, instanceId));
            if (nested.Removed) return nested;
            if (nested.NodeId != null) return (inst.Map.GetValueOrDefault(nested.NodeId), nested.Type, false, null);
            if (nested.Object is { } found)
                return (null, null, false, found with { LevelOf = found.LevelOf != null ? inst.Map.GetValueOrDefault(found.LevelOf) : null });
        }
        return default;
    }

    // True when the id of each object of a file is known. A target that is not one of them is most likely an object that
    // the file had in an earlier version; the source keeps such a change and does nothing with it.
    private static bool HasAllIds(FileStructure st) => st.HasAllIds ??= st.Documents.Values.Where(doc => doc.ClassId == "1001")
        .All(doc => st.InstanceClones?.GetValueOrDefault(doc.Anchor) is { HasOtherIds: false } inst && HasAllIds(inst.Sub)); // no clone for a prefab that is left out

    private static string NoObjectFor(string props, ModelObjectWithoutNode? modelObject) =>
        $"The converter has no object for the changed {props}{(modelObject != null ? $" of {modelObject.Name}" : "")}";

    // True when a file lists the root: a target that no file lists is then another object. Only a model without import
    // settings does not list it.
    private static bool IsRootListed(FileStructure st) =>
        st.InstanceClones?.Values.FirstOrDefault(i => i.RootCloneId == st.RootIds[0]) is { } inst ? IsRootListed(inst.Sub) : !st.IsFbx || st.IsRootListed;

    // True for a component that has no node, such as a script. A target that no file lists is not one: the
    // caller may take it for the root.
    private static bool IsComponentWithoutNode(FileStructure st, string fileId)
    {
        if (TargetOf(st, fileId).Object is { } found && kOtherModelClasses.Contains(found.Type)) return true;
        UnityYamlDoc? doc = FindDocument(st, fileId);
        // A RectTransform at the root of a prefab places the instance.
        if (doc?.ClassId == "224") return (doc.Data?.Map("m_Father")?.Str("fileID") ?? "0") != "0";
        return doc != null && doc.ClassId is not ("1" or "4" or "23" or "33" or "137");
    }

    // `leaveOut(reason)` takes an alias that names two objects: the first one keeps it.
    private static void IndexNestedComponentAliases(FileStructure st, List<UnityYamlDoc> docs, Action<string> leaveOut)
    {
        bool IsAmbiguous(string alias, string type, string sourceId, string instanceId, string sourceGuid)
        {
            if (st.Documents.TryGetValue(alias, out UnityYamlDoc? direct) && (!direct.Stripped || direct.ClassId != type ||
                direct.Data?.Map("m_PrefabInstance")?.Str("fileID") != instanceId ||
                direct.Data?.Map("m_CorrespondingSourceObject")?.Str("fileID") != sourceId ||
                direct.Data?.Map("m_CorrespondingSourceObject")?.Str("guid")?.ToLowerInvariant() != sourceGuid))
                return true;
            return type == "205" ? st.AnchorToNode.ContainsKey(alias) || st.AnchorTypes.ContainsKey(alias) : st.AnchorToLodGroup.ContainsKey(alias);
        }
        if (st.InstanceClones == null) return;
        ILookup<string?, UnityYamlDoc> refsByInstance = docs.Where(d => d.Stripped && d.ClassId is "1" or "4" or "23" or "33" or "205" &&
            d.Data?.Map("m_CorrespondingSourceObject")?.Str("fileID") != null).ToLookup(d => d.Data!.Map("m_PrefabInstance")?.Str("fileID"));
        foreach (var (instanceId, instance) in st.InstanceClones)
        {
            List<UnityYamlDoc> refs = [.. refsByInstance[instanceId]];
            instance.HasOtherIds = refs.Any(d => d.Data!.Map("m_CorrespondingSourceObject")?.Str("guid")?.ToLowerInvariant() != instance.SourceGuid ||
                !kFileIdRe.IsMatch(d.Data.Map("m_CorrespondingSourceObject")!.Str("fileID")!) || NestedId(d.Data.Map("m_CorrespondingSourceObject")!.Str("fileID")!, instanceId) != d.Anchor);
            if (refs.Count == 0 || instance.HasOtherIds) continue;
            foreach (var (anchor, type) in instance.Sub.AnchorTypes)
            {
                if (type is not ("23" or "33" or "108" or "114") && !SkippedComponents.Contains(type)) continue;
                string alias = NestedId(anchor, instanceId);
                string? sourceNode = instance.Sub.AnchorToNode.GetValueOrDefault(anchor);
                string? clone = sourceNode != null ? instance.Map.GetValueOrDefault(sourceNode) : null;
                if (clone == null) continue;
                if (IsAmbiguous(alias, type, anchor, instanceId, instance.SourceGuid) ||
                    (st.AnchorToNode.TryGetValue(alias, out string? prior) && prior != clone))
                {
                    leaveOut($"Ambiguous nested component identity {alias} in instance {instanceId}");
                    continue;
                }
                st.AnchorToNode[alias] = clone;
                st.AnchorTypes[alias] = type;
            }
            foreach (var (anchor, group) in instance.Sub.AnchorToLodGroup)
            {
                string alias = NestedId(anchor, instanceId);
                LodSourceGroup clone = instance.GroupClones[group];
                if (IsAmbiguous(alias, "205", anchor, instanceId, instance.SourceGuid) ||
                    (st.AnchorToLodGroup.TryGetValue(alias, out LodSourceGroup? prior) && prior != clone))
                {
                    leaveOut($"Ambiguous nested component identity {alias} in instance {instanceId}");
                    continue;
                }
                st.AnchorToLodGroup[alias] = clone;
            }
        }
    }

    // The node of the mesh in a file that is one model with one mesh, and nothing else: a mesh override with a target that
    // no file lists is for it. Null for another file.
    private static string? SoleMeshOf(FileStructure st)
    {
        if (st.IsFbx) return st.SoleMeshId;
        return st.InstanceClones?.Values.FirstOrDefault() is { } inst && st.Count == inst.Map.Count && SoleMeshOf(inst.Sub) is { } mesh
            ? inst.Map.GetValueOrDefault(mesh) : null;
    }

    // The name of an instance: its own, or that of its prefab.
    private static string InstanceName(Ctx ctx, UnityYamlDoc doc)
    {
        string guid = (doc.Data!.Map("m_SourcePrefab")?.Str("guid") ?? "").ToLowerInvariant();
        YamlMap? rename = doc.Data.Map("m_Modification")?.List("m_Modifications")?.OfType<YamlMap>()
            .FirstOrDefault(m => m.Str("propertyPath") == "m_Name" && Truthy01Value(m["value"]));
        return rename != null ? Js.ToJsString(rename["value"]) : ctx.PkgGet(guid) != null ? Resolvers.FbxStem(ctx, guid) : $"prefab {guid}";
    }

    // Takes the objects and components that the instance removes out of its clone.
    private static void ApplyRemovals(FileStructure st, FileStructure sub, Dictionary<string, string> map, Dictionary<LodSourceGroup, LodSourceGroup> groupClones,
        YamlMap mod, string instanceId, Action<string> leaveOverrideOut, Func<string, ModelObjectWithoutNode?, bool> isOutdated)
    {
        List<string> ListOf(string key) => (mod.List(key) ?? []).OfType<YamlMap>().Select(r => r.Str("fileID") ?? "0").Where(id => id != "0").ToList();
        List<string> objects = ListOf("m_RemovedGameObjects");
        foreach (string id in objects.Concat(ListOf("m_RemovedComponents")))
        {
            (string? nodeId, string? type, bool removed, ModelObjectWithoutNode? modelObject) = TargetOf(sub, id);
            if (kFileIdRe.IsMatch(id)) st.RemovedIds.Add(NestedId(id, instanceId));
            if (sub.AnchorToLodGroup.TryGetValue(id, out LodSourceGroup? group)) groupClones[group].Enabled = false;
            SceneNode? node = nodeId != null ? st.TryGet(map.GetValueOrDefault(nodeId)) : null;
            if (node == null && !removed && objects.Contains(id) && !isOutdated(id, modelObject)) leaveOverrideOut($"Unresolved removed object {modelObject?.Name ?? id}, so it is still there");
            if (node == null) continue;
            if (type == "1") node.Active = false;
            else if (type is "23" or "33") RemoveMesh(node);
            else if (type == "108") node.Light = null;
            else if (type != null) node.SkippedComponents.Remove(type);
        }
    }

    private static readonly Regex kMatSizeRe = new(@"^m_Materials\.Array\.size$", RegexOptions.Compiled);
    private static readonly Regex kMatDataRe = new(@"^m_Materials\.Array\.data\[([0-9]+)\]$", RegexOptions.Compiled);
    private static readonly Regex kMatAnyRe = new(@"^m_Materials\.Array\.", RegexOptions.Compiled);

    private sealed class Modification
    {
        public bool TargetPresent;   // JS truthiness of m.target
        public string? Target;       // m.target.fileID
        public string? TargetGuid;
        public string? PropertyPath;
        public object? Value;
        public string? ObjectRefGuid;
        public YamlMap? ObjectReference;
    }

    // JS: `!m.target` — falsy when absent, null, or empty string.
    private static bool HasTarget(Modification m) => m.TargetPresent;

    private static bool TruthyPath(Modification m) =>
        m.PropertyPath is string p && p.Length > 0;

    // Expand one PrefabInstance doc into `st`.
    public static void ExpandPrefabInstance(Ctx ctx, FileStructure st, UnityYamlDoc doc, List<string> stack,
        (List<string> T4, List<string> T1)? strippedRefs)
    {
        YamlMap mod = doc.Data!.Map("m_Modification") ?? new YamlMap();
        string? srcGuidRaw = doc.Data.Map("m_SourcePrefab")?.Str("guid");
        string? srcGuid = srcGuidRaw != null ? Js.ToJsString(srcGuidRaw).ToLowerInvariant() : null;
        if (srcGuid == "") srcGuid = null;
        string assetPath = ctx.PkgGet(st.SourceGuid)!.AssetPath, where = $"{assetPath}: {InstanceName(ctx, doc)}", id = $"{assetPath}/{doc.Anchor}";
        FileStructure? sub = null;
        if (srcGuid == null) LeftOutParts.Note("prefab.leftOut", where, "the instance names no prefab", id);
        else if (stack.Contains(srcGuid)) LeftOutParts.Note("prefab.leftOut", where, "the prefab contains itself", id);
        else sub = LeftOutParts.ConvertOrLeaveOut(ctx, srcGuid, "prefab.leftOut", where, () =>
        {
            if (ctx.PkgGet(srcGuid) == null) throw new InvalidDataException($"the package does not have the prefab {srcGuid}");
            FileStructure? built = BuildFileStructure(ctx, srcGuid, stack);
            if (built == null || built.RootIds.Count == 0)
                throw new InvalidDataException($"no object in {ctx.PkgGet(srcGuid)!.AssetPath} can be converted");
            return built;
        }, id);
        if (sub == null)
        {
            G.Stats.UnresolvedPrefabSources++;
            return;
        }
        if (sub.RootIds.Count != 1)
            G.Warn($"prefab {srcGuid} has {sub.RootIds.Count} roots; using first", ctx.Verbose);

        LodSource.RecordStructuralOperations(st, sub, doc);

        G.Stats.PrefabInstancesExpanded++;

        var map = new Dictionary<string, string>();
        foreach (string sid in sub.NodeOrder)
        {
            SceneNode c = sub.Get(sid).Clone();
            c.Order = st.Count;
            map[sid] = c.Id;
            st.Add(c);
        }
        foreach (string sid in sub.NodeOrder)
        {
            SceneNode snode = sub.Get(sid);
            SceneNode c = st.Get(map[sid]);
            c.Father = snode.Father != null ? map.GetValueOrDefault(snode.Father) : null;
        }
        string rootCloneId = map[sub.RootIds[0]];
        SceneNode rootClone = st.Get(rootCloneId);
        rootClone.Father = null;
        string? tp = mod.Map("m_TransformParent")?.Str("fileID");
        rootClone.FatherAnchor = string.IsNullOrEmpty(tp) ? "0" : tp;
        foreach (string sid in sub.NodeOrder)
        {
            if (sid == sub.RootIds[0]) continue;
            SceneNode c = st.Get(map[sid]);
            c.Father ??= rootCloneId;
        }

        // Collect modifications (m_Modifications list).
        var groupState = LodSource.CloneGroups(st, sub, map, doc.Anchor, mod.List("m_Modifications"));
        var mods = new List<Modification>();
        if (mod["m_Modifications"] is YamlList modList)
        {
            foreach (object? mRaw in modList)
            {
                if (mRaw is not YamlMap m) { mods.Add(new Modification()); continue; }
                if (groupState.Handled.Contains(m)) continue;
                object? target = m["target"];
                mods.Add(new Modification
                {
                    TargetPresent = target is YamlMap || target is YamlList
                        || (target is string ts && ts.Length > 0),
                    Target = (target as YamlMap)?.Str("fileID"),
                    TargetGuid = (target as YamlMap)?.Str("guid"),
                    PropertyPath = m.Str("propertyPath"),
                    Value = m["value"],
                    ObjectRefGuid = m.Map("objectReference")?.Str("guid"),
                    ObjectReference = m.Map("objectReference"),
                });
            }
        }

        // An override that names nothing here is passed over, and the report names the instance.
        void LeaveOverrideOut(string reason) =>
            rootClone.Problems.Add(("prefab.override", $"{reason} ({ctx.PkgGet(srcGuid!)!.AssetPath})"));
        groupState.Problems.ForEach(LeaveOverrideOut);
        var outdatedIds = new List<string>();
        // Asked for a target without a node.
        bool IsOutdated(string id, ModelObjectWithoutNode? modelObject)
        {
            if (modelObject != null || !kFileIdRe.IsMatch(id) || !HasAllIds(sub) || FindDocument(sub, id) != null) return false;
            if (!outdatedIds.Contains(id)) outdatedIds.Add(id);
            return true;
        }

        foreach (Modification m in mods)
        {
            if (m.PropertyPath != "m_Mesh") continue;
            if (!m.TargetPresent || m.TargetGuid?.ToLowerInvariant() != srcGuid)
            {
                LeaveOverrideOut($"Mesh override target {m.TargetGuid ?? "no guid"}/{m.Target ?? "no id"} is outside the prefab");
                continue;
            }
            UnityYamlDoc? targetDoc = FindDocument(sub, m.Target);
            (string? nodeId, string? type, bool removed, ModelObjectWithoutNode? modelObject) = TargetOf(sub, m.Target);
            // A mesh collider (64) is not converted, nor a skinned (137) or a particle renderer (199) of a prefab.
            if (removed || modelObject?.Type == "64" || targetDoc?.ClassId is "64" or "137" or "199") continue;
            SceneNode? node = nodeId != null && type == "33" ? st.TryGet(map.GetValueOrDefault(nodeId)) : null;
            if (node == null && modelObject == null && targetDoc == null && !HasAllIds(sub) && SoleMeshOf(sub) is { } onlyMesh) node = st.TryGet(map.GetValueOrDefault(onlyMesh));
            if (node == null && nodeId == null && m.Target != null && IsOutdated(m.Target, modelObject)) continue;
            if (node == null)
            {
                LeaveOverrideOut($"Unresolved MeshFilter override {m.Target ?? "no id"}, so the mesh of the prefab stays");
            }
            else if (m.ObjectReference == null || !m.ObjectReference.Has("fileID"))
            {
                RemoveMesh(node);
                node.Problems.Add(("mesh.leftOut", $"Missing MeshFilter objectReference {m.Target ?? "no id"}"));
            }
            else
            {
                BindMesh(node, m.ObjectReference, st);
            }
        }

        // Material overrides: recover m_Materials.Array mods per renderer target.
        var materialSeenTargets = new HashSet<string>();
        const int kMaxMaterialSlots = 4096; // far above a real mesh; a larger number is damage, and would fill the memory
        {
            var matByTarget = new Dictionary<string, (int? Size, Dictionary<int, UnityObjectReference?> Slots)>();
            var matTargetOrder = new List<string>();
            foreach (Modification m in mods)
            {
                if (!TruthyPath(m) || !HasTarget(m)) continue;
                string t = string.IsNullOrEmpty(m.Target) ? "0" : m.Target!;
                Match sz = kMatSizeRe.Match(m.PropertyPath!);
                Match dm = kMatDataRe.Match(m.PropertyPath!);
                if (!sz.Success && !dm.Success) continue;
                if (m.TargetGuid?.ToLowerInvariant() != srcGuid)
                {
                    LeaveOverrideOut($"Material override target {m.TargetGuid ?? "no guid"}/{t} is outside the prefab");
                    continue;
                }
                if (!matByTarget.TryGetValue(t, out (int? Size, Dictionary<int, UnityObjectReference?> Slots) rec))
                {
                    rec = (null, []);
                    matTargetOrder.Add(t);
                }
                if (sz.Success)
                {
                    if (m.Value is string sizeText && Regex.IsMatch(sizeText, "^[0-9]+$") && int.TryParse(sizeText, out int size) && size <= kMaxMaterialSlots)
                        rec.Size = size;
                    else
                        LeaveOverrideOut($"Invalid material array size {m.Value ?? "no value"}");
                }
                else
                {
                    if (!int.TryParse(dm.Groups[1].Value, out int idx) || idx >= kMaxMaterialSlots)
                        LeaveOverrideOut($"Invalid material array index {dm.Groups[1].Value}");
                    else if (m.ObjectReference == null || !m.ObjectReference.Has("fileID"))
                        LeaveOverrideOut($"Missing material objectReference {t}");
                    else
                        rec.Slots[idx] = MaterialReference(rootClone, m.ObjectReference, idx, st);
                }
                matByTarget[t] = rec;
            }
            if (matTargetOrder.Count > 0)
            {
                var meshClones = new List<SceneNode>();
                foreach (string cid in map.Values)
                {
                    SceneNode c = st.Get(cid);
                    if (c.MeshRef != null || c.MeshPrimitive != null) meshClones.Add(c);
                }
                SceneNode? soleMeshClone = meshClones.Count == 1 ? meshClones[0]
                    : (rootClone.MeshRef != null ? rootClone : null);
                bool singleTarget = matTargetOrder.Count == 1;
                foreach (string t in matTargetOrder)
                {
                    (int? Size, Dictionary<int, UnityObjectReference?> Slots) rec = matByTarget[t];
                    materialSeenTargets.Add(t);
                    (string? nodeId, string? type, bool removed, ModelObjectWithoutNode? modelObject) = TargetOf(sub, t);
                    if (removed || (SkippedComponents.Contains(type) && type != "137") || (nodeId == null && IsComponentWithoutNode(sub, t))) continue;
                    if (modelObject?.LevelOf is string levelOf && st.TryGet(map.GetValueOrDefault(levelOf)) is { } near)
                    {
                        foreach ((int slot, UnityObjectReference? reference) in rec.Slots) near.LaterLevelMaterials[(modelObject.Name, slot)] = reference?.Guid;
                        continue;
                    }
                    SceneNode? node = nodeId != null && type is "23" or "137" ? st.TryGet(map.GetValueOrDefault(nodeId!)) : null;
                    if (node == null && modelObject == null && singleTarget && sub.IsFbx && !sub.HasPartIds) node = soleMeshClone;
                    if (node == null && IsOutdated(t, modelObject)) continue;
                    if (node == null)
                    {
                        G.Stats.DroppedMaterialOverrides += rec.Slots.Values.Count(v => v != null);
                        LeaveOverrideOut(NoObjectFor("m_Materials", modelObject));
                        continue;
                    }
                    if (rec.Size is int size)
                    {
                        node.MaterialRefs = [.. Enumerable.Range(0, size).Select(i => i < node.MaterialRefs.Count ? node.MaterialRefs[i] : null)];
                        foreach (int idx in rec.Slots.Keys.Where(i => i >= size).ToList())
                        {
                            LeaveOverrideOut($"Material slot {idx} exceeds overridden array size {size}");
                            rec.Slots.Remove(idx);
                        }
                    }
                    foreach ((int idx, UnityObjectReference? reference) in rec.Slots)
                        node.SetMaterialReference(idx, reference);
                    node.MatCount = Math.Max(1, node.MaterialRefs.Count);
                    G.Stats.MaterialOverridesBound += rec.Slots.Values.Count(v => v != null);
                }
            }
        }

        // Root discrimination via stripped-doc corr ids.
        string? rootTransformCorr = null, rootGoCorr = null;
        if (strippedRefs != null)
        {
            bool IsUnlisted(string id) => TargetOf(sub, id) is { NodeId: null, Removed: false, Object: null };
            List<string> un4 = [.. strippedRefs.Value.T4.Where(IsUnlisted)];
            List<string> un1 = [.. strippedRefs.Value.T1.Where(IsUnlisted)];
            if (un4.Count == 1) rootTransformCorr = un4[0];
            if (un1.Count == 1) rootGoCorr = un1[0];
        }

        // Apply modifications grouped by target fileID.
        var groups = new Dictionary<string, List<Modification>>();
        var groupOrder = new List<string>();
        foreach (Modification m in mods)
        {
            if (!HasTarget(m) || m.PropertyPath == "m_Mesh") continue;
            string t = string.IsNullOrEmpty(m.Target) ? "0" : m.Target!;
            if (!groups.TryGetValue(t, out List<Modification>? list))
            {
                list = [];
                groups[t] = list;
                groupOrder.Add(t);
            }
            list.Add(m);
        }
        SceneNode? soleMesh = SoleMeshOf(sub) is { } soleMeshId ? st.TryGet(map.GetValueOrDefault(soleMeshId)) : null;
        bool rootListed = IsRootListed(sub) || groupOrder.Any(target => TargetOf(sub, target).NodeId == sub.RootIds[0]);
        bool rootTrsApplied = false, rootNameApplied = false;
        foreach (string target in groupOrder)
        {
            List<Modification> groupMods = groups[target];
            if (materialSeenTargets.Contains(target)
                && groupMods.All(m => m.PropertyPath != null && kMatAnyRe.IsMatch(m.PropertyPath)))
            {
                continue;
            }
            if (!kFileIdRe.IsMatch(target))
            {
                LeaveOverrideOut($"Invalid override target {target}");
                continue;
            }
            (string? nodeId, string? type, bool removed, ModelObjectWithoutNode? modelObject) = TargetOf(sub, target);
            if (removed) continue;
            SceneNode? node = nodeId != null ? st.TryGet(map.GetValueOrDefault(nodeId)) : null;
            if (node == null && IsComponentWithoutNode(sub, target)) continue;
            if (node == null)
            {
                List<string> used = [.. groupMods.Select(m => m.PropertyPath ?? "").Distinct().Where(p => kTrsProps.Contains(p) || kObjectProps.Contains(p))];
                if (used.Count == 0) continue;
                bool hasTrs = used.Any(kTrsProps.Contains), hasName = used.Contains("m_Name");
                bool isOfRenderer = soleMesh != null && used.All(kRendererProps.Contains);
                bool isKnownRoot = target == rootTransformCorr || target == rootGoCorr || FindDocument(sub, target)?.ClassId == "224";
                // An instance names its root, and places it: the first target with a name or a place is the root. Another
                // change goes there only when the prefab has no second object, and to the renderer only when it has no second one.
                bool isRoot = isKnownRoot || (!rootListed && (hasTrs ? rootTransformCorr == null && !rootTrsApplied
                    : (hasName && !rootNameApplied) || ((isOfRenderer || map.Count == 1) && rootTransformCorr == null)));
                if (!isRoot && IsOutdated(target, modelObject)) continue;
                if (!isRoot)
                {
                    if (!hasTrs) G.Stats.DroppedDeepPropOverrides++;
                    else if (rootTransformCorr != null) G.Stats.DroppedDeepTrsOverrides++;
                    else G.Stats.ModTargetConflicts++;
                    if (groupMods.Any(m => m.PropertyPath == "m_IsActive" && !Truthy01(m.Value))) G.Stats.DroppedDeepActiveDisables++;
                    LeaveOverrideOut(NoObjectFor(string.Join(", ", used), modelObject));
                    continue;
                }
                if (hasTrs) rootTrsApplied = true;
                if (hasName) rootNameApplied = true;
                if (!isKnownRoot) G.Stats.ModTargetFallbacks++;
                node = isOfRenderer ? soleMesh! : rootClone;
            }
            foreach (Modification m in groupMods)
                ApplyModification(node, m.PropertyPath, m.Value, type);
        }
        ApplyRemovals(st, sub, map, groupState.Clones, mod, doc.Anchor, LeaveOverrideOut, IsOutdated);
        if (outdatedIds.Count > 0) LeaveOverrideOut($"No object has the id {string.Join(" or ", outdatedIds)}, so the change is left out; most likely an earlier version of the file had the object");

        st.InstanceClones ??= [];
        st.InstanceClones[doc.Anchor] = new InstanceClone { SourceGuid = srcGuid!, Sub = sub, Map = map, GroupClones = groupState.Clones, RootCloneId = rootCloneId };
    }

    private static void ApplyLightModification(LightInfo light, string? prop, object? value)
    {
        switch (prop)
        {
            case "m_Enabled": light.Enabled = Truthy01(value); break;
            case "m_Type": light.Type = LightType(value); break;
            case "m_Intensity": light.Intensity = AsNum(value, light.Intensity); break;
            case "m_Range": light.Range = AsNum(value, light.Range); break;
            case "m_Color.r": light.Color[0] = AsNum(value, light.Color[0]); break;
            case "m_Color.g": light.Color[1] = AsNum(value, light.Color[1]); break;
            case "m_Color.b": light.Color[2] = AsNum(value, light.Color[2]); break;
            case "m_Shadows.m_Type": light.Shadows = Truthy01(value); break;
            default: break; // cookie, flare, culling mask, baking, ... have no counterpart
        }
    }

    // `type` is the class of the component that the change names; null when no file lists it.
    public static void ApplyModification(SceneNode node, string? prop, object? value, string? type)
    {
        if (type == "108")
        {
            // Null when a prefab in between removed the light.
            if (node.Light != null) ApplyLightModification(node.Light, prop, value);
            return;
        }
        if (type == "114")
        {
            double tier = AsNum(value, double.NaN);
            if (prop == "m_AdditionalLightsShadowResolutionTier") node.UrpShadowTier = double.IsNaN(tier) ? null : tier;
            return;
        }
        if (type != null && SkippedComponents.Contains(type))
        {
            // A prefab in between can have removed the component.
            if (prop == "m_Enabled" && node.SkippedComponents.ContainsKey(type)) node.SkippedComponents[type] = Truthy01(value);
            return;
        }
        switch (prop)
        {
            case "m_LocalPosition.x": node.Pos[0] = AsNum(value, node.Pos[0]); break;
            case "m_LocalPosition.y": node.Pos[1] = AsNum(value, node.Pos[1]); break;
            case "m_LocalPosition.z": node.Pos[2] = AsNum(value, node.Pos[2]); break;
            case "m_LocalRotation.x": node.Rot[0] = AsNum(value, node.Rot[0]); break;
            case "m_LocalRotation.y": node.Rot[1] = AsNum(value, node.Rot[1]); break;
            case "m_LocalRotation.z": node.Rot[2] = AsNum(value, node.Rot[2]); break;
            case "m_LocalRotation.w": node.Rot[3] = AsNum(value, node.Rot[3]); break;
            case "m_LocalScale.x": node.Scale[0] = AsNum(value, node.Scale[0]); break;
            case "m_LocalScale.y": node.Scale[1] = AsNum(value, node.Scale[1]); break;
            case "m_LocalScale.z": node.Scale[2] = AsNum(value, node.Scale[2]); break;
            case "m_Name":
                if (Truthy01Value(value)) node.Name = Js.ToJsString(value);
                break;
            case "m_IsActive": node.Active = Truthy01(value); break;
            case "m_Enabled": node.RendererEnabled = Truthy01(value); break;
            case "m_CastShadows": node.CastMode = AsNum(value, 0); break;
            case "m_ReceiveShadows": node.ReceiveShadows = Truthy01(value); break;
            default: break;
        }
    }

    // JS `if (value)` truthiness for the rename case.
    private static bool Truthy01Value(object? value) =>
        value is string s ? s.Length > 0 : value != null;
}
