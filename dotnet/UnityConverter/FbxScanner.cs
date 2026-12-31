using System.Buffers.Binary;
using System.Text;
using System.Text.RegularExpressions;

namespace GameEngine.UnityConverter;

/// Binary-FBX node-table scanner — port of the convert.js one. One FBX has several objects when a prop has parts, levels or
/// colliders. The scanner reads the table of the objects (never the geometry payloads), so that the converter makes one object
/// for each of them, with the name, the parent and the transform that the source shows. An ASCII or unreadable FBX has no nodes.
internal static class FbxScanner
{
    public const double kFbxCmToMeters = 0.01;
    public static readonly Regex kFbxColliderRe = new(
        "(^UCX_|^UBX_|^USP_|^UCP_|collider$|collision$)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled);
    private static readonly Regex kSkinInTextFbxRe = new(@"^\s*Deformer:.*""Skin""", RegexOptions.Multiline | RegexOptions.Compiled);

    public sealed class MeshNode
    {
        public required string Id;
        public required string Name;
        public required string MeshName; // the name that the engine gives to the mesh: that of the geometry, or of the first node with it
        public required string Geometry;
        public bool IsSkinned;
    }

    /// A transform in the parent, in the frame of the engine.
    public sealed record Place(double[] Pos, double[] Rot, double[] Scale);

    /// A node of a model, with or without a mesh.
    public sealed record ModelObject(string Id, string Name, string? Parent, bool HasMesh, Place Place);

    /// The nodes of a model.
    public sealed class Scan
    {
        public List<MeshNode> Meshes = [];
        public List<ModelObject>? Objects; // null when the file is not readable
        public bool IsSkinned;
        public bool HasAllMeshes; // an older file has its meshes in the nodes of the objects, and they are not read
        // Id of a mesh -> name of its node; see Resolvers.ModelMeshName.
        public Dictionary<string, string>? NodeNames;
    }

    private sealed class FbxNode
    {
        public required string Name;
        public List<object?> Props = [];
        public List<FbxNode> Children = [];
        public long End;
    }

    private sealed class ParsedFbx
    {
        public uint Version;
        public List<FbxNode> Roots = [];
    }

    private const int kMaxNodeDepth = 256;

    private static ParsedFbx? ParseFbxBinary(byte[] buf)
    {
        if (buf.Length < 27) return null;
        if (Encoding.Latin1.GetString(buf, 0, 20) != "Kaydara FBX Binary  ") return null;
        uint version = BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(23, 4));
        bool big = version >= 7500;
        int nullLen = big ? 25 : 13;

        FbxNode? ReadNode(long off, int depth)
        {
            // JS survives hostile nesting via a caught RangeError; .NET stack
            // overflow is uncatchable, so cap explicitly (legit FBX stays <64).
            if (depth > kMaxNodeDepth) throw new InvalidDataException("FBX node nesting exceeds depth cap");
            long endOffset = big
                ? (long)BinaryPrimitives.ReadUInt64LittleEndian(buf.AsSpan((int)off, 8))
                : BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan((int)off, 4));
            long numProps = big
                ? (long)BinaryPrimitives.ReadUInt64LittleEndian(buf.AsSpan((int)(off + 8), 8))
                : BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan((int)(off + 4), 4));
            byte nameLen = buf[big ? (int)(off + 24) : (int)(off + 12)];
            long p = big ? off + 25 : off + 13;
            string name = Encoding.Latin1.GetString(buf, (int)p, nameLen);
            p += nameLen;
            if (endOffset == 0) return null;
            var props = new List<object?>();
            long q = p;
            for (long i = 0; i < numProps; i++)
            {
                char t = (char)buf[(int)q];
                q += 1;
                switch (t)
                {
                    case 'Y':
                        props.Add((double)BinaryPrimitives.ReadInt16LittleEndian(buf.AsSpan((int)q, 2)));
                        q += 2;
                        break;
                    case 'C':
                        props.Add(buf[(int)q] != 0);
                        q += 1;
                        break;
                    case 'I':
                        props.Add((double)BinaryPrimitives.ReadInt32LittleEndian(buf.AsSpan((int)q, 4)));
                        q += 4;
                        break;
                    case 'F':
                        props.Add((double)BinaryPrimitives.ReadSingleLittleEndian(buf.AsSpan((int)q, 4)));
                        q += 4;
                        break;
                    case 'D':
                        props.Add(BinaryPrimitives.ReadDoubleLittleEndian(buf.AsSpan((int)q, 8)));
                        q += 8;
                        break;
                    case 'L':
                        props.Add(BinaryPrimitives.ReadInt64LittleEndian(buf.AsSpan((int)q, 8)));
                        q += 8;
                        break;
                    case 'S':
                    case 'R':
                    {
                        uint n = BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan((int)q, 4));
                        q += 4;
                        props.Add(t == 'S' ? Encoding.UTF8.GetString(buf, (int)q, (int)n) : null);
                        q += n;
                        break;
                    }
                    case 'f':
                    case 'd':
                    case 'l':
                    case 'i':
                    case 'b':
                    {
                        uint n = BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan((int)q, 4));
                        uint enc = BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan((int)(q + 4), 4));
                        uint clen = BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan((int)(q + 8), 4));
                        q += 12;
                        props.Add(null);
                        int elem = t switch { 'f' => 4, 'd' => 8, 'l' => 8, 'i' => 4, 'b' => 1, _ => 0 };
                        q += enc == 1 ? clen : (long)n * elem;
                        break;
                    }
                    default:
                        return null;
                }
            }
            var children = new List<FbxNode>();
            long pp = q;
            while (pp < endOffset - nullLen + 1 && pp < endOffset)
            {
                FbxNode? c = ReadNode(pp, depth + 1);
                if (c == null) { pp += nullLen; break; }
                children.Add(c);
                pp = c.End;
            }
            return new FbxNode { Name = name, Props = props, Children = children, End = endOffset };
        }

        var roots = new List<FbxNode>();
        long offTop = 27;
        while (offTop < buf.Length)
        {
            FbxNode? n = ReadNode(offTop, 0);
            if (n == null) break;
            roots.Add(n);
            offTop = n.End;
            bool allFound = true;
            foreach (string k in (string[])["Objects", "Connections", "GlobalSettings"])
                if (!roots.Any(r => r.Name == k)) { allFound = false; break; }
            if (allFound) break;
        }
        return new ParsedFbx { Version = version, Roots = roots };
    }

    private sealed class Model
    {
        public required string Id;
        public required string Name;
        public required Transform Transform;
        public string? Parent;
        public bool Mesh;
        public string MeshName = "";
        public string? Geometry;
    }

    // The transform of an object, in the units of the file. The engine moves an object to its pivot when it turns and scales
    // about the same point; Pivot is that point, and zero for another object. The children are measured from it.
    private sealed record Transform(double[] Pos, double[] Rot, double[] Scale, double[] Pivot);

    // The axes of each FBX rotation order, by its number: the first one turns first.
    private static readonly string[] kRotationOrders = ["xyz", "xzy", "yzx", "yxz", "zxy", "zyx"];

    private static double[] FbxQuat(double[] angles, string order = "xyz")
    {
        double[] rot = [0, 0, 0, 1];
        foreach (char axis in order)
        {
            int i = "xyz".IndexOf(axis);
            double half = angles[i] * Math.PI / 360;
            double[] turn = [0, 0, 0, Math.Cos(half)];
            turn[i] = Math.Sin(half);
            rot = Emitter.QMul(turn, rot);
        }
        return rot;
    }

    private static Transform ReadTransform(FbxNode? p70)
    {
        object? Prop(string key, int i) =>
            p70?.Children.FirstOrDefault(c => c.Props.Count > 0 && (c.Props[0] as string) == key)?.Props.ElementAtOrDefault(i);
        double[] Vec3(string key, double fallback = 0) =>
            [.. Enumerable.Range(4, 3).Select(i => Prop(key, i) is double value && double.IsFinite(value) ? value : fallback)];

        double[] turnPivot = Vec3("RotationPivot"), scalePivot = Vec3("ScalingPivot"), scaleOffset = Vec3("ScalingOffset"), scale = Vec3("Lcl Scaling", 1);
        double[] move = Vec3("Lcl Translation"), turnOffset = Vec3("RotationOffset");
        int order = Prop("RotationOrder", 4) is double number ? Array.FindIndex([0.0, 1, 2, 3, 4, 5], n => n == number) : 0;
        double[] rot = Emitter.QMul(Emitter.QMul(FbxQuat(Vec3("PreRotation")), FbxQuat(Vec3("Lcl Rotation"), kRotationOrders[Math.Max(order, 0)])),
            Emitter.Conj(FbxQuat(Vec3("PostRotation"))));
        bool isOnePivot = turnPivot.Zip(scalePivot, (a, b) => Math.Abs(a - b)).Sum() <= 1e-3;
        double[] pivot = isOnePivot ? turnPivot : [0, 0, 0];
        double[] inner = Emitter.QRotate(rot, [.. turnPivot.Select((value, i) => scaleOffset[i] + scalePivot[i] - value + scale[i] * (pivot[i] - scalePivot[i]))]);
        return new Transform([.. move.Select((value, i) => value + turnOffset[i] + turnPivot[i] + inner[i])], rot, scale, pivot);
    }

    public static Scan ScanFbxMeshNodes(PkgEntry entry)
    {
        if (!G.FbxNodeCache.TryGetValue(entry.Dir, out Scan? scan))
        {
            scan = ReadFbxMeshNodes(LeftOutParts.AssetFile(entry));
            G.FbxNodeCache[entry.Dir] = scan;
        }
        return scan;
    }

    private static Scan ReadFbxMeshNodes(string file)
    {
        ParsedFbx? fbx = null;
        byte[] data = File.ReadAllBytes(file);
        try
        {
            fbx = ParseFbxBinary(data);
        }
        catch
        {
            // The file is damaged.
        }
        FbxNode? objects = fbx?.Roots.FirstOrDefault(r => r.Name == "Objects");
        if (fbx == null || objects == null) return new Scan { IsSkinned = kSkinInTextFbxRe.IsMatch(Encoding.Latin1.GetString(data)) };
        FbxNode? conns = fbx.Roots.FirstOrDefault(r => r.Name == "Connections");
        FbxNode? gs = fbx.Roots.FirstOrDefault(r => r.Name == "GlobalSettings");

        double unitScaleFactor = 1;
        if (gs != null)
        {
            FbxNode? p70 = gs.Children.FirstOrDefault(c => c.Name == "Properties70");
            if (p70 != null)
                foreach (FbxNode p in p70.Children)
                    if (p.Props.Count > 4 && (p.Props[0] as string) == "UnitScaleFactor" && p.Props[4] is double d)
                        unitScaleFactor = d;
        }
        double cm = unitScaleFactor / 100;
        if (cm == 0) cm = kFbxCmToMeters; // JS `|| kFbxCmToMeters` falsy-0 fallback

        var models = new Dictionary<string, Model>();
        var modelOrder = new List<string>();
        var geometryNames = new Dictionary<string, string>(); // a geometry without a name takes that of the first object that is connected to it, as in the engine
        var skins = new HashSet<string>();
        var skinnedGeometries = new HashSet<string>();
        foreach (FbxNode o in objects.Children)
        {
            string id = o.Props.Count > 0 ? PropIdString(o.Props[0]) : "undefined";
            if (o.Name == "Geometry")
            {
                geometryNames[id] = (o.Props.Count > 1 ? Js.ToJsString(o.Props[1] ?? "") : "").Split('\0')[0];
                continue;
            }
            if (o.Name == "Deformer" && o.Props.Contains("Skin")) skins.Add(id);
            if (o.Name != "Model") continue;
            FbxNode? p70 = o.Children.FirstOrDefault(c => c.Name == "Properties70");
            var model = new Model
            {
                Id = id,
                Name = (o.Props.Count > 1 ? Js.ToJsString(o.Props[1] ?? "") : "").Split('\0')[0],
                Transform = ReadTransform(p70),
            };
            if (!models.ContainsKey(id)) modelOrder.Add(id);
            models[id] = model;
        }
        if (conns != null)
        {
            foreach (FbxNode c in conns.Children)
            {
                if (c.Name != "C" || c.Props.Count < 3 || (c.Props[0] as string) != "OO") continue;
                string child = PropIdString(c.Props[1]);
                string parent = PropIdString(c.Props[2]);
                if (models.ContainsKey(child) && models.ContainsKey(parent)) models[child].Parent = parent;
                if (geometryNames.TryGetValue(child, out string? meshName) && models.TryGetValue(parent, out Model? owner))
                {
                    if (meshName.Length == 0) meshName = geometryNames[child] = owner.Name;
                    owner.Mesh = true;
                    owner.MeshName = meshName;
                    owner.Geometry = child;
                }
                if (skins.Contains(child)) skinnedGeometries.Add(parent);
            }
        }
        // Only a damaged file has a circle of parents.
        foreach (string id in modelOrder)
        {
            var above = new HashSet<string>();
            for (Model? m = models[id]; m != null; m = m.Parent != null ? models[m.Parent] : null)
            {
                above.Add(m.Id);
                if (m.Parent != null && above.Contains(m.Parent)) m.Parent = null;
            }
        }
        var result = new List<MeshNode>();
        foreach (string id in modelOrder)
        {
            Model m = models[id];
            if (!m.Mesh) continue;
            result.Add(new MeshNode { Id = m.Id, Name = m.Name, MeshName = m.MeshName, Geometry = m.Geometry!,
                IsSkinned = skinnedGeometries.Contains(m.Geometry!) });
        }
        // The frame of the engine is in meters and has X mirrored. An object stands at its pivot, so its parent does too.
        Place PlaceOf(Model m)
        {
            var (pos, rot, scale, _) = m.Transform;
            double[] from = m.Parent != null ? models[m.Parent].Transform.Pivot : [0, 0, 0];
            return new Place([-(pos[0] - from[0]) * cm, (pos[1] - from[1]) * cm, (pos[2] - from[2]) * cm], [rot[0], -rot[1], -rot[2], rot[3]], scale);
        }
        return new Scan
        {
            Meshes = result,
            Objects = [.. modelOrder.Select(id => new ModelObject(id, models[id].Name, models[id].Parent, models[id].Mesh, PlaceOf(models[id])))],
            IsSkinned = skins.Count > 0,
            HasAllMeshes = fbx.Version >= 7000,
        };
    }

    // JS: `typeof p === 'bigint' ? p.toString() : String(p)` — L props are
    // long here, numeric props are double.
    private static string PropIdString(object? p) => p switch
    {
        long l => l.ToString(System.Globalization.CultureInfo.InvariantCulture),
        _ => Js.ToJsString(p),
    };
}
