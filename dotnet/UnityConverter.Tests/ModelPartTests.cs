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
        Assert.Contains("LODGroup.bias = 0.82", m_Scene.Entities["Near"]); // log2(0.5 / 0.2) - 0.5
        foreach (string name in new[] { "Cart", "Outdated", "Outdated wheel", "Far moss", "Twins" })
            Assert.DoesNotContain("MeshRenderer.material", m_Scene.Entities[name]);
        Assert.False(m_Scene.Entities.ContainsKey("Door that is off"));
    }

    [Fact]
    public void AChangeWithoutAnObjectIsNamed()
    {
        Assert.Equal(
        [
            "lodGroup.levelMaterial: Grass and moss, Far moss, Bush/Near: A later level has a material of its own, and the engine draws it with the material of the first level",
            "prefab.override: Moved: The converter has no object for the changed m_IsActive of Wheels (Assets/Models/SM_Cart.fbx)",
            "prefab.override: Moved: The converter has no object for the changed m_LocalPosition.x of SM_Cart_Tür (Assets/Models/SM_Cart.fbx)",
            "prefab.override: Moved: Unresolved MeshFilter override -5744305917784895833, so the mesh of the prefab stays (Assets/Models/SM_Cart.fbx)",
            "prefab.override: Outdated: No object has the id -3037436221236286565 or -2018819448776146602 or 6013834695561384078 or -8755093868958725265, so the change is left out; most likely an earlier version of the file had the object (Assets/Models/SM_Cart.fbx)",
            "prefab.override: Twins: The converter has no object for the changed m_Materials (Assets/Models/SM_Twins.fbx)",
        ], m_Scene.Report.Where(line => line.StartsWith("prefab.", StringComparison.Ordinal) || line.StartsWith("lodGroup.levelMaterial", StringComparison.Ordinal)));
    }

    [Fact]
    public void WhatAModelHasInItsFileDecidesWhetherItIsConverted()
    {
        var placed = new ConvertedPackage("model-parts", "PlacedModels.unity");
        Assert.Contains(kPaint, placed.Entities["Boulder"]); // Rock.fbx, a model without a skin
        Assert.Contains("meshName = \"Rock\"", placed.Entities["Boulder"]);
        Assert.Contains("position = (0, 1, 0)", placed.Entities["Buckle"]); // the only mesh of SM_Hero.fbx without a skin
        Assert.Contains("meshName = \"Buckle\"", placed.Entities["Buckle"]);
        Assert.DoesNotContain("MeshRenderer", placed.Entities["Hero"]);
        // The root of a model has a known place, and a bone has none.
        string hero = placed.Entities["Hero"].Split('"')[1];
        Assert.Contains($"parent=\"{hero}\"", placed.Entities["Stone at the feet"]);
        Assert.Contains("meshName = \"Rock\"", placed.Entities["Stone at the feet"]);
        foreach (string name in new[] { "Hat", "Lantern", "Helmet", "Head" }) Assert.False(placed.Entities.ContainsKey(name), name);
        // Of the two skinned meshes, the cloak of the hero is off, and so is the body of the squire.
        Assert.Equal(
        [
            "mesh.leftOut: Hero/Head/Lantern, Hero/Head/Hat, Guard/Head/Helmet: it is on a bone of a skinned model, and a skinned model is not converted",
            "mesh.skinned: Hero/SM_Hero, Squire/Cloak, Guard/SM_Hero, Guard/Cloak: a skinned mesh is not converted, so a character, a cloth or another moving model is missing",
            "light.leftOut: Hero/Head/Lantern: it is on a bone of a skinned model, and a skinned model is not converted",
        ], placed.Report);
    }
}
