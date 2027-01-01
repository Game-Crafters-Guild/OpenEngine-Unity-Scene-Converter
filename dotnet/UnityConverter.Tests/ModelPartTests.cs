using Xunit;

namespace GameEngine.UnityConverter.Tests;

/// Changes of the objects inside a model of the newer kind, whose ids are hashes. The npm suite reads the same files.
public sealed class ModelPartTests
{
    private const string kPaint = "material = [path=\"Materials_Unity/Paint__";
    private readonly ConvertedPackage m_Scene = new("model-parts", "ModelParts.unity");

    private static string IdOf(ConvertedPackage scene, string name) => scene.Entities[name].Split('"')[1];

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
        Assert.False(m_Scene.Entities.ContainsKey("Moved wheel")); // the group above it is off
        Assert.Matches($@"parent=""{IdOf(m_Scene, "Moved")}""[\s\S]*position = \(3, 0, 0\)", m_Scene.Entities["Moved door"]);
    }

    [Fact]
    public void AChangeWithoutAnObjectIsNamed()
    {
        Assert.Equal(
        [
            "lodGroup.levelMaterial: Grass and moss, Far moss, Bush/Near: A later level has a material of its own, and the engine draws it with the material of the first level",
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
        Assert.Contains($"parent=\"{IdOf(placed, "Hero")}\"", placed.Entities["Stone at the feet"]);
        Assert.Contains("meshName = \"Rock\"", placed.Entities["Stone at the feet"]);
        foreach (string name in new[] { "Hat", "Lantern", "Helmet", "Head" }) Assert.False(placed.Entities.ContainsKey(name), name);
        // Of the two skinned meshes, the cloak of the hero is off, and so is the body of the squire.
        Assert.Equal(
        [
            "mesh.leftOut: Hero/Hips/Head/Lantern, Hero/Hips/Head/Hat, Guard/Hips/Head/Helmet: the object is below a bone or a group of a skinned model, and the place of such a part is not known",
            "mesh.skinned: Hero/SM_Hero, Squire/Cloak, Guard/SM_Hero, Guard/Cloak: a skinned mesh is not converted, so a character, a cloth or another moving model is missing",
            "light.leftOut: Hero/Hips/Head/Lantern: the object is below a bone or a group of a skinned model, and the place of such a part is not known",
        ], placed.Report);
    }

    [Fact]
    public void AMeshOfASkinnedModelIsConvertedOnlyWhenItsPlaceAndItsGeometryAreKnown()
    {
        var scene = new ConvertedPackage("model-parts", "SkinnedModels.unity");
        // The first mesh of Knight.fbx has no skin, and it is not the mesh of the object at the root.
        Assert.Contains("position = (0, 1, 0)", scene.Entities["Clasp"]);
        Assert.Contains("meshName = \"Clasp\"", scene.Entities["Clasp"]);
        Assert.Matches(@"position = \(0, 0.8, 0\)\nTransform.rotation = \(0, 0, -0.7071068, 0.7071068\)\n", scene.Entities["Belt"]);
        Assert.Matches($@"parent=""{IdOf(scene, "Belt")}""[\s\S]*position = \(-0.1, 0, 0\)", scene.Entities["Pouch"]);
        Assert.Contains("position = (-1, 0, 0)", scene.Entities["Hammer"]); // Smith.fbx has a name for each geometry
        Assert.Contains("meshName = \"Cube\"", scene.Entities["Hammer"]);
        Assert.DoesNotContain("MeshRenderer", scene.Entities["Knight"] + scene.Entities["Smith"]);
        // Monk.fbx does not say which object the stool is attached to, so it is at the root.
        Assert.Contains($"parent=\"{IdOf(scene, "Monk")}\"", scene.Entities["Stool"]);
        // The sword is below a bone. Scribe.fbx is a text file, and Locator.fbx has no mesh.
        Assert.Equal(["Belt", "Clasp", "Hammer", "Knight", "Monk", "Pouch", "Smith", "Stool"], scene.Entities.Keys.Order());
        Assert.Equal(
        [
            "mesh.leftOut: Knight/Hips, Knight/Hips/Sword, Knight/Hips/Sword/Gem, Scribe/Bone/Cap: the object is below a bone or a group of a skinned model, and the place of such a part is not known",
            "mesh.leftOut: Marker: the model file has no mesh",
            "mesh.leftOut: Smith/Nail: another mesh of the model has the same name, and only the first one is converted",
            "mesh.skinned: Knight/Knight_Body, Smith/Smith_Body, Scribe, Monk/Monk_Body: a skinned mesh is not converted, so a character, a cloth or another moving model is missing",
            "light.leftOut: Knight/Hips: the object is below a bone or a group of a skinned model, and the place of such a part is not known",
        ], scene.Report);
    }
    [Fact]
    public void EachObjectOfAModelHasThePlaceTheTurnAndTheSizeThatItHasInTheFile()
    {
        var scene = new ConvertedPackage("model-parts", "ModelPlaces.unity");
        string ParentOf(string name)
        {
            string[] head = scene.Entities[name].Split('\n')[0].Split('"'); // id="e_2" parent="e_1"
            return head.Length > 3 ? scene.Entities.Keys.FirstOrDefault(parent => IdOf(scene, parent) == head[3], "") : "";
        }
        void HasTransform(string name, string position, string rotation, string scale) =>
            Assert.Contains($"position = ({position})\nTransform.rotation = ({rotation})\nTransform.scale = ({scale})\n", scene.Entities[name]);

        HasTransform("Crane", "0, 0, 0", "0, 0, 0, 1", "2, 2, 2");
        foreach (string arm in new[] { "First arm", "Arm" }) HasTransform(arm, "0, 1, 0", "0, 0, -0.7071068, 0.7071068", "1, 1, 1");
        HasTransform("Moved arm", "0, 3, 0", "0, 0, -0.7071068, 0.7071068", "1, 1, 1");
        // The hook has an offset, a pivot, a turn before its own and an order of its angles.
        foreach (string hook in new[] { "Hook", "Moved hook" }) HasTransform(hook, "-0.6, 0.05, 0", "0, -0.7071068, -0.7071068, 0", "0.5, 1, 1");
        HasTransform("Lid_LOD0", "0, 0, 0.3", "0, 0, 0, 1", "1, 1, 1");
        Assert.Contains("meshName = \"Lid\"", scene.Entities["Lid_LOD0"]); // a second part with levels
        // An object that the scene attaches to a group of the model, also in a prefab.
        Assert.Equal(["First arm", "Arm", "Arm", "Moved arm"], new[] { "Bell", "Yard bell", "Hook", "Moved hook" }.Select(ParentOf));
        Assert.False(scene.Entities.ContainsKey("Hidden hook")); // the group above it is off
        // The only mesh of a model becomes the object itself, unless it has a place of its own or the scene attaches something.
        HasTransform("Fern", "7, 0, 0", "0, 0, 0, 1", "1, 1, 1");
        Assert.Contains("meshName = \"Fern\"", scene.Entities["Fern"]);
        Assert.Contains(kPaint, scene.Entities["Fern"]);
        Assert.Equal(["Fern with a cup", "Fern with a cup"], new[] { "Fern_LOD0", "Second cup" }.Select(ParentOf));
        HasTransform("Shrub_LOD0", "-1, 0, 0", "0, 0, 0, 1", "1, 1, 1");
        // Named geometry: each mesh has its object, and only two meshes with one name cannot be told apart.
        Assert.Contains("meshName = \"Cube\"", scene.Entities["Big"]);
        Assert.Contains("meshName = \"Cube.001\"", scene.Entities["Small"]);
        Assert.Equal(["mesh.leftOut: Rocks/Copy: another mesh of the model has the same name, and only the first one is converted"], scene.Report);
    }

    [Fact]
    public void AMeshGoesByTheNameThatTheEngineGivesIt()
    {
        var scene = new ConvertedPackage("model-parts", "ModelNames.unity");
        // Two objects with one geometry show the mesh with the name of the first one.
        foreach (string wheel in new[] { "Left wheel", "Right wheel" }) Assert.Contains("meshName = \"Left wheel\"", scene.Entities[wheel]);
        // A plant on a stand without a mesh stays an object of its own.
        Assert.Contains("meshName = \"Fern\"", scene.Entities["Plant"]);
        Assert.DoesNotContain("meshName", scene.Entities["Stand"]);
        // It is not known which object of the hedge is switched off.
        Assert.Contains("meshName = \"Hedge\"", scene.Entities["Hedge"]);
        Assert.Equal([
            "mesh.leftOut: Chest/Lower drawer/Handle: another mesh of the model has the same name, and only the first one is converted",
            "mesh.leftOut: Stand: the model file has no mesh",
            "prefab.override: Hedge: The converter has no object for the changed m_IsActive (Assets/Models/Hedge.fbx)",
        ], scene.Report);
    }
}
