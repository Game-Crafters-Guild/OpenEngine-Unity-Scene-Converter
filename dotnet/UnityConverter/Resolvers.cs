using System.Text.RegularExpressions;

namespace GameEngine.UnityConverter;

/// Mesh-asset resolution: assetdb-first, then pack seeding — port of
/// fbxStem / resolveMeshAsset / seedPackModel / relativizeToProject.
internal static class Resolvers
{
    public static string FbxStem(Ctx ctx, string unityGuid)
    {
        PkgEntry? e = ctx.PkgGet(unityGuid);
        return e != null ? Js.PathBasename(e.AssetPath, Js.PathExtname(e.AssetPath)) : unityGuid;
    }

    private static AssetRef ResolveSerializedMesh(Ctx ctx, UnityObjectReference source, PkgEntry entry)
    {
        if (Js.PathExtname(entry.AssetPath).ToLowerInvariant() != ".asset")
            throw new InvalidDataException($"Unsupported MeshFilter asset ({source.FileId})");
        if (string.IsNullOrEmpty(source.FileId)) throw new InvalidDataException($"Serialized Mesh reference has no fileID: {source.Guid}");
        if (ctx.SerializedMeshes.TryGetValue(source, out AssetRef? cached)) return cached;
        UnityStaticMesh.Mesh mesh = UnityStaticMesh.Read(LeftOutParts.ReadAsset(entry), source.FileId);
        if (ctx.ModelSeedDir == null) throw new InvalidDataException("Serialized Unity Mesh conversion requires --project");
        string relative = $"SerializedMeshes/{source.Guid}/{source.FileId}.glb";
        string destination = Js.PathJoin(ctx.ModelSeedDir, relative);
        mesh.Name = Emitter.SanitizeName(mesh.Name);
        if (mesh.Name.Length == 0) mesh.Name = "UnityMesh";
        byte[] data = UnityStaticMesh.EncodeGlb(mesh);
        Directory.CreateDirectory(Js.PathDirname(destination));
        if (!File.Exists(destination) || !File.ReadAllBytes(destination).AsSpan().SequenceEqual(data))
            File.WriteAllBytes(destination, data);
        if (mesh.RepairedTangentVertices.Count > 0)
            G.Warn($"{entry.AssetPath}: repaired undefined tangents at vertices {string.Join(", ", mesh.RepairedTangentVertices)}", ctx.Verbose);
        ConvertCli.RecordOutput(ctx, destination, "model");
        var result = new AssetRef { Guid = "", Path = $"{Materials.kModelSeedRel}/{relative}", Seeded = true,
            MeshName = mesh.Name, PartCount = mesh.Submeshes.Count };
        G.ProgressItem("models", result.Path);
        ctx.SerializedMeshes[source] = result;
        return result;
    }

    public static AssetRef? MeshAssetOrLeaveOut(Ctx ctx, UnityObjectReference source, string where, string id)
    {
        PkgEntry? entry = ctx.PkgGet(source.Guid);
        return LeftOutParts.ConvertOrLeaveOut(ctx, $"{source.Guid}/{source.FileId}", "mesh.leftOut", where, () =>
        {
            AssetRef? result;
            try { result = ResolveMeshAsset(ctx, source); }
            catch (Exception err) when (LeftOutParts.IsBadPart(err))
            {
                throw new InvalidDataException($"{entry?.AssetPath}: {LeftOutParts.ReasonOf(err)}", err);
            }
            // Without a project folder no model is copied, and the count of unresolved meshes says it.
            if (result == null && entry == null) throw new InvalidDataException($"the package does not have the mesh asset {source.Guid}");
            if (result == null && ctx.ModelSeedDir != null)
                throw new InvalidDataException($"{entry!.AssetPath}: the path of the model is not valid");
            return result;
        }, id);
    }

    // The import of the engine puts the levels "<name>_LOD<n>" of a mesh into one mesh "<name>". Where it leaves them
    // apart, it finds level 0 by this name too.
    private static string WithoutLevel(List<FbxScanner.MeshNode> meshes, string meshName)
    {
        Match match = kLevelRe.Match(meshName);
        if (!match.Success) return meshName;
        string name = match.Groups[1].Value;
        bool Has(string other) => meshes.Exists(mesh => string.Equals(mesh.MeshName, other, StringComparison.OrdinalIgnoreCase));
        return (match.Groups[2].Value.All(digit => digit == '0') ? !Has(name) : Has(name) || Has($"{name}_LOD0")) ? name : meshName;
    }
    private static readonly Regex kLevelRe = new("^(.+)_lod([0-9]+)$", RegexOptions.Compiled | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    // The name that the engine gives to the mesh of a reference. An older model lists the ids of its meshes in its import
    // settings; the id of a newer one is a hash of the name of its node. The name of the object decides only when the id
    // names no mesh of the model.
    public static string ModelMeshName(Ctx ctx, UnityObjectReference source, string objectName)
    {
        PkgEntry? entry = ctx.PkgGet(source.Guid);
        FbxScanner.Scan? scan = entry != null && entry.AssetPath.EndsWith(".fbx", StringComparison.OrdinalIgnoreCase)
            ? FbxScanner.ScanFbxMeshNodes(entry) : null;
        if (string.IsNullOrEmpty(source.FileId)) return Emitter.SanitizeName(WithoutLevel(scan?.Meshes ?? [], objectName)); // the converter took the name from the model
        if (scan == null || scan.Meshes.Count == 0) return Emitter.SanitizeName(WithoutLevel([], Emitter.WithoutNumber(objectName)));
        if (scan.NodeNames == null)
        {
            scan.NodeNames = [];
            foreach (FbxScanner.MeshNode mesh in scan.Meshes) scan.NodeNames[XxHash64.Of($"Type:Mesh->{mesh.Name}0")] = mesh.Name;
            foreach ((string id, string type, string name) in SceneStructure.ReadModelIds(entry!).Ids)
                if (type == "43") scan.NodeNames[id] = name;
        }
        string? nodeName = scan.NodeNames.GetValueOrDefault(source.FileId);
        List<FbxScanner.MeshNode> found = scan.Meshes.FindAll(mesh => mesh.Name == nodeName);
        if (found.Count == 0)
        {
            string objectMesh = Emitter.WithoutNumber(objectName);
            found = scan.Meshes.Count > 1 ? scan.Meshes.FindAll(mesh => mesh.Name == objectMesh) : scan.Meshes;
        }
        if (found.Count == 1) return Emitter.SanitizeName(WithoutLevel(scan.Meshes, found[0].MeshName));
        throw new InvalidDataException($"{entry!.AssetPath}: "
            + (found.Count > 0 ? $"{found.Count} meshes have the name {found[0].Name}" : $"the model has no mesh with the id {source.FileId}"));
    }

    public static AssetRef? ResolveMeshAsset(Ctx ctx, UnityObjectReference source)
    {
        string unityFbxGuid = source.Guid;
        PkgEntry? entry = ctx.PkgGet(unityFbxGuid);
        if (entry != null && Js.PathExtname(entry.AssetPath).ToLowerInvariant() != ".fbx")
            return ResolveSerializedMesh(ctx, source, entry);
        if (G.MeshRefCache.TryGetValue(unityFbxGuid, out AssetRef? cached)) return cached;
        AssetRef? result = null;
        if (ctx.AssetDbIndex != null)
        {
            string stem = FbxStem(ctx, unityFbxGuid).ToLowerInvariant();
            List<AssetRef> candidates = ctx.AssetDbIndex.ByStem.GetValueOrDefault(stem) ?? [];
            if (candidates.Count > 0)
            {
                AssetRef best = candidates.OrderBy(c => c.Path.Length).First();
                if (candidates.Count > 1)
                    G.Warn($"ambiguous stem '{stem}': {candidates.Count} assetdb entries; using {best.Path}", ctx.Verbose);
                result = new AssetRef { Guid = best.Guid, Path = RelativizeToProject(ctx, best.Path) };
            }
        }
        result ??= SeedPackModel(ctx, unityFbxGuid);
        G.MeshRefCache[unityFbxGuid] = result;
        return result;
    }

    // Assetdb miss -> extract the pack's FBX bytes into Models_Unity/ and
    // reference by PATH with an empty guid (SceneIO path-fallback binds it
    // after the editor's move pass registers the file).
    public static AssetRef? SeedPackModel(Ctx ctx, string unityFbxGuid)
    {
        if (ctx.ModelSeedDir == null) return null;
        PkgEntry? e = ctx.PkgGet(unityFbxGuid);
        if (e == null || Js.PathExtname(e.AssetPath).ToLowerInvariant() != ".fbx") return null;
        string packRel = e.AssetPath.Replace('\\', '/');
        if (packRel.StartsWith("assets/", StringComparison.OrdinalIgnoreCase)) packRel = packRel[7..];
        if (packRel.Split('/').Any(seg => seg == "" || seg == "..")) return null;
        string rel = $"{Materials.kModelSeedRel}/{packRel}";
        string dest = Js.PathJoin(ctx.ModelSeedDir, packRel);
        LeftOutParts.CopyAsset(e, dest);
        ConvertCli.RecordOutput(ctx, dest, "model");
        G.ProgressItem("models", rel);
        return new AssetRef { Guid = "", Path = rel, Seeded = true };
    }

    public static string RelativizeToProject(Ctx ctx, string p)
    {
        string norm = p.Replace('\\', '/');
        if (ctx.ProjectDir == null) return norm;
        string proj = ctx.ProjectDir.Replace('\\', '/').TrimEnd('/') + "/";
        if (norm.StartsWith(proj, StringComparison.OrdinalIgnoreCase))
            return norm[proj.Length..];
        return norm;
    }
}
