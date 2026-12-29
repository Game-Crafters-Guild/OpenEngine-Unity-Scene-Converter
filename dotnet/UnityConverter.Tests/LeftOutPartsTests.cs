using GameEngine.UnityConverter;
using Xunit;

namespace GameEngine.UnityConverter.Tests;

// One part of a scene that cannot be converted never stops the scene: it is left out, everything else is converted, and
// the report names the part by its path with the reason. tests/left-out-parts.test.mjs reads the same package.
public class LeftOutPartsTests
{
    [Fact]
    public void ABadPartIsLeftOutAndNamedAndEverythingElseIsConverted()
    {
        var scene = new ConvertedPackage("left-out-parts", "LeftOutParts.unity");
        foreach ((string name, string mesh) in new[] { ("First", "Cube"), ("BadMaterial", "Cube"), ("Loop", "Cube"), ("Lid", "Sphere"),
            ("Handle", "Capsule"), ("PropWithRemovals", "Cube"), ("Last", "Cube") })
            Assert.Contains($"meshPrimitive = {mesh}", scene.Entities[name]);
        foreach (string name in new[] { "Broken1", "Broken6", "NoMesh", "PropWithBadOverrides" })
            Assert.DoesNotContain("MeshRenderer", scene.Entities[name]);
        Assert.Equal(
        [
            "prefab.reference: Assets/Scenes/LeftOutParts.unity: Duplicate Unity document identity 1000",
            "prefab.reference: Assets/Scenes/LeftOutParts.unity: Duplicate Unity document identity 1001",
            "prefab.leftOut: Assets/Prefabs/Loop.prefab: Inner: the prefab contains itself",
            "prefab.leftOut: Assets/Scenes/LeftOutParts.unity: Canvas: no object in Assets/Prefabs/Canvas.prefab can be converted",
            "prefab.leftOut: Assets/Scenes/LeftOutParts.unity: Lost: the package does not have the prefab a0000000000000000000000000000006",
            "lodGroup.leftOut: Group: Unresolved LODGroup renderer a0000000000000000000000000000001/9999",
            "mesh.leftOut: Group/Broken1, Group/Broken2, Group/Broken3, Group/Broken4, Group/Broken5 and 1 more: Assets/Meshes/Broken.asset: Unsupported Unity Mesh version",
            "mesh.leftOut: Group/Pillar: Unsupported builtin MeshFilter reference: Cylinder",
            "mesh.leftOut: NoMesh: the package does not have the mesh asset a0000000000000000000000000000007",
            "mesh.leftOut: PropWithBadOverrides: Unsupported builtin MeshFilter reference: Quad",
            "material.leftOut: BadMaterial: slot 0: Invalid source reference not-a-guid/2100000",
            "prefab.override: PropWithBadOverrides: Invalid material array size 99999 (Assets/Prefabs/Prop.prefab)",
            "prefab.override: PropWithBadOverrides: Unresolved LODGroup override 777 (Assets/Prefabs/Prop.prefab)",
            "prefab.override: PropWithBadOverrides: Unresolved MeshFilter override 777, so the mesh of the prefab stays (Assets/Prefabs/Prop.prefab)",
            "prefab.override: PropWithRemovals: Unresolved removed object 888, so it is still there (Assets/Prefabs/Prop.prefab)",
        ], scene.Report.Where(line => !line.StartsWith("lodGroup.runtimeSelection", StringComparison.Ordinal)));
    }

    [Fact]
    public void AFaultOfTheMachineStopsTheRun()
    {
        var ctx = new Ctx { Pkg = [], PkgOrder = [], PkgDir = "" };
        foreach (Exception fault in new Exception[] { new IOException("disk full"), new UnauthorizedAccessException(), new OperationCanceledException() })
            Assert.Same(fault, Record.Exception(() => LeftOutParts.ConvertOrLeaveOut<string>(ctx, "asset", "mesh.leftOut", "Object", () => throw fault)));
        Assert.Null(LeftOutParts.ConvertOrLeaveOut<string>(ctx, "asset", "mesh.leftOut", "Object", () => throw new FileNotFoundException()));
        Assert.Equal("the package has no data for it", ctx.BrokenAssets["asset"]);
        LeftOutParts.Clear();
    }
}
