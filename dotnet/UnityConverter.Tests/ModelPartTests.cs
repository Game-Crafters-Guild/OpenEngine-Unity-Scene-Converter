using Xunit;

namespace GameEngine.UnityConverter.Tests;

/// Changes of the objects inside a model of the newer kind, whose ids are hashes. The npm suite reads the same files.
public sealed class ModelPartTests
{
    private const string kPaint = "material = [path=\"Materials_Unity/Paint__";
    private readonly ConvertedPackage m_Scene = new("model-parts", "ModelParts.unity");

    [Fact]
    public void AChangeFindsItsObjectInTheModel()
    {
        foreach (string name in new[] { "Painted wheel", "Wagon wheel", "Kept", "Grass", "Grass and moss" })
            Assert.Contains(kPaint, m_Scene.Entities[name]);
        Assert.Contains("shadowCasting = Off", m_Scene.Entities["Painted wheel"]);
        Assert.Contains("meshName = \"SM_Cart_Wheel\"", m_Scene.Entities["Painted wheel"]);
        foreach (string name in new[] { "Cart", "Outdated", "Outdated wheel", "Far moss", "Twins" })
            Assert.DoesNotContain("MeshRenderer.material", m_Scene.Entities[name]);
        Assert.False(m_Scene.Entities.ContainsKey("Door that is off"));
    }

    [Fact]
    public void AChangeWithoutAnObjectIsNamed()
    {
        Assert.Equal(
        [
            "prefab.override: Moved: The converter has no object for the changed m_IsActive of Wheels (Assets/Models/SM_Cart.fbx)",
            "prefab.override: Moved: The converter has no object for the changed m_LocalPosition.x of SM_Cart_Door (Assets/Models/SM_Cart.fbx)",
            "prefab.override: Outdated: No object has the id -2018819448776146602 or 6013834695561384078, so the change does nothing, as in the source (Assets/Models/SM_Cart.fbx)",
            "prefab.override: Twins: The converter has no object for the changed m_Materials (Assets/Models/SM_Twins.fbx)",
            "lodGroup.levelMaterial: Grass and moss, Far moss, Bush/Near: A later level has a material of its own, and the engine draws it with the material of the first level",
        ], m_Scene.Report.Where(line => line.StartsWith("prefab.", StringComparison.Ordinal) || line.StartsWith("lodGroup.levelMaterial", StringComparison.Ordinal)));
    }
}
