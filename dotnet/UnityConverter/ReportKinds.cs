namespace GameEngine.UnityConverter;

/// The two halves of a line about parts that are left out: the paths of the first ones with the number of the others,
/// and the reason.
internal sealed record DroppedParts(string Where, string Reason);

/// One line of the report. `Count` is how many objects, assets or settings the line is about.
internal readonly record struct ReportEntry(string Kind, string Effect, string Title, int Count, string Detail, DroppedParts? Parts);

/// The kinds of the report and the order of its lines — port of convert.js kReportKinds / reportEntries.
internal static class ReportKinds
{
    // What each kind means for the scene (content that is missing, content that is changed, or a note), and the words
    // that a user reads for it. The report has the kinds in this order. Must match kReportKinds of convert.js.
    private static readonly (string Kind, string Effect, string Title)[] s_Kinds =
    [
        ("terrain.leftOut", "missing", "Terrains"),
        ("prefab.leftOut", "missing", "Prefabs"),
        ("mesh.leftOut", "missing", "Meshes"),
        ("mesh.skinned", "missing", "Skinned meshes"),
        ("renderer.embeddedSource", "missing", "Meshes and materials stored in a scene or a prefab"),
        ("mesh.hidden", "missing", "Hidden meshes"),
        ("material.leftOut", "missing", "Materials"),
        ("texture.leftOut", "missing", "Textures"),
        ("volume.leftOut", "missing", "Volume profiles"),
        ("light.leftOut", "missing", "Spot and area lights"),
        ("particles.leftOut", "missing", "Particle systems and visual effects"),
        ("renderer.leftOut", "missing", "Lines, trails, sprites, billboards, and texts"),
        ("camera.leftOut", "missing", "Cameras"),
        ("mesh.defaultMaterials", "changed", "Default materials"),
        ("material", "changed", "Material settings"),
        ("lodGroup.levelMaterial", "changed", "Materials of later levels of detail"),
        ("lodGroup.leftOut", "changed", "Level of detail groups"),
        ("prefab.override", "changed", "Changes of prefab instances"),
        ("prefab.reference", "changed", "References in prefab files"),
        ("volume grade", "changed", "Post-processing settings"),
        ("renderer.shadowCasting", "changed", "Two-sided shadows"),
        ("lodGroup.laterLevels", "note", "Meshes of later levels of detail"),
        ("component.leftOut", "note", "Components without a counterpart"),
        ("script.leftOut", "note", "Scripts"),
    ];

    // The entries of the report, each line once: missing content first, then changed content, then notes.
    public static List<ReportEntry> Entries()
    {
        var linesByKind = s_Kinds.ToDictionary(k => k.Kind, _ => new SortedDictionary<string, (int Count, DroppedParts? Parts)>(StringComparer.Ordinal));
        foreach ((string kind, string detail, int count, DroppedParts? parts) in G.DroppedSettings) linesByKind[kind][detail] = (count, parts);
        return [.. s_Kinds.SelectMany(k => linesByKind[k.Kind]
            .Select(line => new ReportEntry(k.Kind, k.Effect, k.Title, line.Value.Count, line.Key, line.Value.Parts)))];
    }
}
