using Xunit;

namespace GameEngine.UnityConverter.Tests;

// An object shows the mesh that its reference names, not the one that has the name of the object.
// tests/model-meshes.test.mjs reads the same package.
public class ModelMeshTests
{
    [Fact]
    public void TheIdOfAReferenceGivesTheMesh()
    {
        var scene = new ConvertedPackage("model-meshes", "ModelMeshes.unity");
        Assert.Contains("meshName = \"SM_Cabinet_Drawer_01\"", scene.Entities["Tray"]);
        Assert.Contains("meshName = \"SM_Cabinet_Drawer_02\"", scene.Entities["SM_Cabinet_Drawer_01 (1)"]);
        Assert.Contains("meshName = \"Mesh.002\"", scene.Entities["Cover"]);
        Assert.Contains("meshName = \"Mesh.001\"", scene.Entities["Pot"]);

        // The model does not have the id: the name of the object decides, or the mesh is left out and named.
        Assert.Contains("meshName = \"SM_Cabinet_Drawer_02\"", scene.Entities["SM_Cabinet_Drawer_02 (1)"]);
        Assert.DoesNotContain("MeshRenderer", scene.Entities["Lost"]);
        Assert.Equal(["mesh.leftOut: Furniture/Lost: Assets/Models/SM_Cabinet.fbx: the model has no mesh with the id 4242"], scene.Report.Where(line => line.StartsWith("mesh.", StringComparison.Ordinal)));
    }

    [Fact]
    public void OneLevelOfAGroupIsConverted()
    {
        var scene = new ConvertedPackage("model-meshes", "ModelMeshes.unity");
        Assert.Contains("meshName = \"SM_Oak\"", scene.Entities["Trunk near"]);
        Assert.Contains("meshName = \"SM_Oak_Leaves\"", scene.Entities["Leaves near"]);
        Assert.DoesNotContain("Trunk far", scene.Entities.Keys);
        Assert.DoesNotContain("Leaves far", scene.Entities.Keys);

        // An instance switches this group off, so it shows all its levels.
        Assert.Contains("meshName = \"SM_Oak\"", scene.Entities["Trunk of all"]);
        Assert.Contains("meshName = \"SM_Oak\"", scene.Entities["Far trunk of all"]);
        Assert.Contains("meshName = \"SM_Oak_Leaves\"", scene.Entities["Far leaves of all"]);

        // No group has these.
        Assert.Contains("meshName = \"SM_Oak_Leaves\"", scene.Entities["Alone"]);
        Assert.Contains("meshName = \"SM_Stump_LOD1\"", scene.Entities["Stump"]);
    }

    [Fact]
    public void TheLevelsOfAnObjectChangeAtAboutTheHeightsOfTheSource()
    {
        var scene = new ConvertedPackage("model-meshes", "ModelMeshes.unity");
        // The engine changes them at 0.5 and 0.2 of the picture, the source at 0.125 and 0.05: two steps of log2 later, less 0.5 for the sphere.
        Assert.Contains("LODGroup.bias = 1.5\n", scene.Entities["Trunk near"]);
        foreach (string name in new[] { "Trunk of all", "Leaves near", "Alone" }) Assert.DoesNotContain("LODGroup", scene.Entities[name]);
    }

    [Fact]
    public void AGroupWhoseFirstLevelIsNotShownGivesTheFirstLevelThatIs()
    {
        var scene = new ConvertedPackage("model-meshes", "ShownLevels.unity");
        bool IsShown(string name) => scene.Entities.GetValueOrDefault(name) is { } text && text.Contains("MeshRenderer") && !text.Contains("enabled = false");
        IEnumerable<string> ShownOf(string name) => new[] { $"Near {name}", $"Far {name}" }.Where(IsShown);

        Assert.Equal(["Near as it is"], ShownOf("as it is"));
        foreach (string name in new[] { "switched off", "disabled", "removed", "lost" }) Assert.Equal([$"Far {name}"], ShownOf(name));
        Assert.Equal(["Near with gaps"], ShownOf("with gaps"));
        Assert.Contains("LODGroup.bias = 0.5\n", scene.Entities["Near with gaps"]);
        foreach (string name in new[] { "In both levels", "With it" })
        {
            Assert.True(IsShown(name));
            Assert.DoesNotContain("LODGroup", scene.Entities[name]);
        }
        Assert.Equal(["Near without group", "Far without group"], ShownOf("without group"));
        Assert.Contains("Near with nothing on", scene.Entities.Keys);
        Assert.Contains("Far with nothing on", scene.Entities.Keys);
        Assert.Equal(["Shared", "Other"], new[] { "Shared", "Other" }.Where(IsShown));

        // The far shape stays only as the parent of the object below it.
        Assert.Equal(["Near shape", "Nest"], new[] { "Near shape", "Far shape", "Far shape [plane]", "Nest" }.Where(IsShown));
        Assert.Contains("scale = (1, 1, 1)", scene.Entities["Far shape"]);
        Assert.Contains("lodGroup.laterLevels: 3 mesh object(s) of later levels left out: a mesh of the engine has its own levels", scene.Report);
    }

    [Theory]
    [InlineData("", 0xEF46DB3751D8E999)]
    [InlineData("a", 0xD24EC4F1A98C6E5B)]
    [InlineData("Nobody inspects the spammish repetition", 0xFBCEA83C8A378BF1)]
    public void TheHashIsThe64BitXxHash(string text, ulong expected) =>
        Assert.Equal(unchecked((long)expected).ToString(System.Globalization.CultureInfo.InvariantCulture), XxHash64.Of(text));
}
