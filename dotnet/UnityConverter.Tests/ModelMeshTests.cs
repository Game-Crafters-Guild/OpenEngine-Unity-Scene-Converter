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

    [Theory]
    [InlineData("", 0xEF46DB3751D8E999)]
    [InlineData("a", 0xD24EC4F1A98C6E5B)]
    [InlineData("Nobody inspects the spammish repetition", 0xFBCEA83C8A378BF1)]
    public void TheHashIsThe64BitXxHash(string text, ulong expected) =>
        Assert.Equal(unchecked((long)expected).ToString(System.Globalization.CultureInfo.InvariantCulture), XxHash64.Of(text));
}
