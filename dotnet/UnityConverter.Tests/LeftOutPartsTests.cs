using System.Text.Json;
using GameEngine.UnityConverter;
using Xunit;

namespace GameEngine.UnityConverter.Tests;

// One part of a scene that cannot be converted never stops the scene: it is left out, everything else is converted, and
// the report names the part by its path with the reason. tests/left-out-parts.test.mjs reads the same package.
public class LeftOutPartsTests
{
    private const string kLostTexture = "texture.leftOut: Assets/Materials/Paint.mat: the package does not have the texture a000000000000000000000000000000e";

    [Fact]
    public void ABadPartIsLeftOutAndNamedAndEverythingElseIsConverted()
    {
        var scene = new ConvertedPackage("left-out-parts", "LeftOutParts.unity");
        foreach ((string name, string mesh) in new[] { ("First", "Cube"), ("BadMaterial", "Cube"), ("Loop", "Cube"), ("Lid", "Sphere"),
            ("Handle", "Capsule"), ("PropWithRemovals", "Cube"), ("Last", "Cube"), ("LostMaterial", "Cube"), ("RubbishMaterial", "Cube"),
            ("NoDataMaterial", "Cube"), ("LostTexture", "Cube"), ("BuiltinTexture", "Cube"), ("CircleA", "Cube"), ("CircleB", "Sphere") })
            Assert.Contains($"meshPrimitive = {mesh}", scene.Entities[name]);
        foreach (string name in new[] { "Broken1", "Broken6", "NoMesh", "PropWithBadOverrides" })
            Assert.DoesNotContain("MeshRenderer", scene.Entities[name]);
        Assert.Equal(
        [
            "terrain.leftOut: Ground, LandA, LandB: a terrain is not converted, so its ground is missing, with the trees and details on it, if it has any",
            "prefab.leftOut: Assets/Prefabs/Loop.prefab: Inner: the prefab contains itself",
            "prefab.leftOut: Assets/Scenes/LeftOutParts.unity: Canvas: no object in Assets/Prefabs/Canvas.prefab can be converted",
            "prefab.leftOut: Assets/Scenes/LeftOutParts.unity: Lost: the package does not have the prefab a0000000000000000000000000000006",
            "mesh.leftOut: Group/Broken1, Group/Broken2, Group/Broken3, Group/Broken4, Group/Broken5 and 1 more: Assets/Meshes/Broken.asset: Unsupported Unity Mesh version",
            "mesh.leftOut: Group/Pillar: Unsupported builtin MeshFilter reference: Cylinder",
            "mesh.leftOut: NoData: Assets/Models/SM_NoData.fbx: the package has no data for the file",
            "mesh.leftOut: NoMesh: the package does not have the mesh asset a0000000000000000000000000000007",
            "mesh.leftOut: PropWithBadOverrides: Unsupported builtin MeshFilter reference: Quad",
            "material.leftOut: Assets/Materials/NoData.mat: the package has no data for the file",
            "material.leftOut: Assets/Materials/Rubbish.mat: the file holds no material",
            "material.leftOut: BadMaterial: slot 0: Invalid source reference not-a-guid/2100000",
            "material.leftOut: LostMaterial: the package does not have the material a000000000000000000000000000000d",
            "texture.leftOut: Assets/Materials/Glow.mat: the material uses a texture that is built into Unity",
            "texture.leftOut: Assets/Materials/Paint.mat, Assets/Materials/Glow.mat: the package does not have the texture a000000000000000000000000000000e",
            "volume.leftOut: Look: the package does not have the volume profile a000000000000000000000000000000f",
            "lodGroup.leftOut: Group: Unresolved LODGroup renderer a0000000000000000000000000000001/9999",
            "prefab.override: PropWithBadOverrides: Invalid material array size 99999 (Assets/Prefabs/Prop.prefab)",
            "prefab.override: PropWithBadOverrides: No object has the id 777, so the change is left out; most likely an earlier version of the file had the object (Assets/Prefabs/Prop.prefab)",
            "prefab.override: PropWithBadOverrides: Unresolved LODGroup override 777 (Assets/Prefabs/Prop.prefab)",
            "prefab.override: PropWithRemovals: No object has the id 888, so the change is left out; most likely an earlier version of the file had the object (Assets/Prefabs/Prop.prefab)",
            "prefab.reference: Assets/Scenes/LeftOutParts.unity: Duplicate Unity document identity 1000",
            "prefab.reference: Assets/Scenes/LeftOutParts.unity: Duplicate Unity document identity 1001",
            "prefab.reference: Assets/Scenes/LeftOutParts.unity: The object CircleA is above itself, so it has no parent now",
        ], scene.Report);
        Assert.Equal(["missing: Terrains: 3", "missing: Prefabs: 3", "missing: Meshes: 10", "missing: Materials: 4", "missing: Textures: 3",
            "missing: Volume profiles: 1", "changed: Level of detail groups: 1", "changed: Changes of prefab instances: 4",
            "changed: References in prefab files: 3"], scene.Groups);
    }

    [Fact]
    public void AnEntryAboutPartsThatAreLeftOutGivesThePathsAndTheReasonApart()
    {
        var scene = new ConvertedPackage("left-out-parts", "SameNames.unity");
        JsonElement mesh = scene.Entries.First(entry => entry.GetProperty("kind").GetString() == "mesh.leftOut");
        Assert.Equal("Wall x 2, Door, Gate, Roof, Stair and 2 more", mesh.GetProperty("where").GetString());
        Assert.Equal("the package does not have the mesh asset a0000000000000000000000000000007", mesh.GetProperty("reason").GetString());
        Assert.All(scene.Entries, entry => Assert.Equal(entry.GetProperty("detail").GetString(),
            $"{entry.GetProperty("where").GetString()}: {entry.GetProperty("reason").GetString()}"));
    }

    [Fact]
    public void ObjectsThatShareANameAPathAndAReasonCountAsTheNumberOfThem()
    {
        const string stored = "a00000000000000000000000000000f1";
        var scene = new ConvertedPackage("left-out-parts", "SameNames.unity");
        Assert.Equal(
        [
            "prefab.leftOut: Assets/Scenes/SameNames.unity: prefab a0000000000000000000000000000006 x 2: the package does not have the prefab a0000000000000000000000000000006",
            "mesh.leftOut: Wall x 2, Door, Gate, Roof, Stair and 2 more: the package does not have the mesh asset a0000000000000000000000000000007",
            $"renderer.embeddedSource: Chest x 2: embedded Mesh {stored}/4300001 v11, embedded Material {stored}/2100001 slot 0; renderer omitted",
            $"renderer.embeddedSource: Lamp: embedded Material {stored}/2100001 slot 0; renderer omitted",
        ], scene.Report);
        Assert.Equal(["missing: Prefabs: 2", "missing: Meshes: 8", "missing: Meshes and materials stored in a scene or a prefab: 3"], scene.Groups);
    }

    [Fact]
    public void EachKindOfContentThatIsSkippedIsNamedForTheObjectsWhereItIsOn()
    {
        var scene = new ConvertedPackage("left-out-parts", "SkippedKinds.unity");
        Assert.Equal(
        [
            "mesh.skinned: Hero, GuardWhole: a skinned mesh is not converted, so a character, a cloth or another moving model is missing",
            "light.leftOut: Lamp: a spot light or an area light is not converted",
            "particles.leftOut: Smoke: a particle system is not converted",
            "renderer.leftOut: Rope: a line is not converted",
            "renderer.leftOut: Sign: a sprite is not converted",
            "renderer.leftOut: Sparks: a trail is not converted",
            "camera.leftOut: MainCamera, GuardWhole: a camera is not converted",
            "component.leftOut: Crate, GuardWhole, GuardWithLess: a BoxCollider is not converted",
            "script.leftOut: Crate: the script Door.cs is not converted",
        ], scene.Report);
        Assert.Contains("meshPrimitive = Cube", scene.Entities["Crate"]);
    }

    [Fact]
    public void ADamagedVolumeProfileIsNamed()
    {
        var scene = new ConvertedPackage("left-out-parts", "DamagedProfile.unity");
        Assert.Contains("meshPrimitive = Cube", scene.Entities["First"]);
        Assert.Equal([kLostTexture, "volume.leftOut: Assets/Volumes/Rubbish.asset: the file holds no volume profile"], scene.Report);
    }

    [Fact]
    public void AMaterialThatLostItsTextureIsNamedInEachSceneOfARun() =>
        Assert.Contains(kLostTexture, new ConvertedPackage("left-out-parts", "LeftOutParts.unity", "DamagedProfile.unity").Report);

    [Fact]
    public void AProjectThatCannotTakeTheCopyOfAModelStopsTheRun()
    {
        string project = Directory.CreateTempSubdirectory("blocked").FullName;
        try
        {
            Directory.CreateDirectory(Path.Combine(project, "assets"));
            File.WriteAllText(Path.Combine(project, "assets", "Models_Unity"), "a file, not a folder");
            G.MeshRefCache.Clear(); // the editor gives each run its own cache, and these tests share one
            var stderr = new StringWriter();
            Assert.NotEqual(0, ConvertCli.RunWithIO(["--pkg", Path.Combine(AppContext.BaseDirectory, "SharedFixtures", "left-out-parts"),
                "--scene", "LeftOutParts.unity", "--project", project, "--png"], new StringWriter(), stderr));
            Assert.Contains("Models_Unity", stderr.ToString());
        }
        finally
        {
            Directory.Delete(project, true);
        }
    }

    [Fact]
    public void AFaultOfTheMachineStopsTheRun()
    {
        var ctx = new Ctx { Pkg = [], PkgOrder = [], PkgDir = "" };
        foreach (Exception fault in new Exception[] { new IOException("disk full"), new UnauthorizedAccessException(), new OperationCanceledException(), new FileNotFoundException() })
            Assert.Same(fault, Record.Exception(() => LeftOutParts.ConvertOrLeaveOut<string>(ctx, "asset", "mesh.leftOut", "Object", () => throw fault)));
        Assert.Null(LeftOutParts.ConvertOrLeaveOut<string>(ctx, "asset", "mesh.leftOut", "Object", () => throw new InvalidDataException("not a mesh")));
        Assert.Equal("not a mesh", ctx.BrokenAssets["asset"]);
        Assert.StartsWith("Fault of the converter, please report it: ", LeftOutParts.ReasonOf(new NullReferenceException()));
        LeftOutParts.Clear();
    }
}
