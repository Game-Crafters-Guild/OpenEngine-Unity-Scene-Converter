using System.Text.Json;
using Xunit;

namespace GameEngine.UnityConverter.Tests;

// A foliage shader keeps leaf and wood apart, and a see-through surface with a long fade must not become a wall.
// tests/foliage-and-fades.test.mjs reads the same package.
public class FoliageAndFadesTests
{
    private readonly ConvertedPackage m_Scene = new("foliage-and-fades", "FoliageAndFades.unity");

    private string Property(string material, string name) => m_Scene.Materials[material].GetProperty("properties").GetProperty(name).ToString().Replace(" ", "").Replace("\n", "").Replace("\r", "");

    [Fact]
    public void LeafAndWoodEachHaveTheirTextureAndColor()
    {
        JsonElement birch = m_Scene.Materials["Birch"], textures = birch.GetProperty("textures");
        Assert.Equal("foliage.glsl", birch.GetProperty("surfaceShader").GetString());
        Assert.Equal(["albedoMap", "trunkMap", "normalMap"], textures.EnumerateObject().Select(slot => slot.Name));
        Assert.Equal("Textures_Unity/Birch_Bark.png", textures.GetProperty("trunkMap").GetProperty("path").GetString());
        Assert.Equal([0.25, -1.5], textures.GetProperty("trunkMap").GetProperty("offset").EnumerateArray().Select(x => x.GetDouble()));
        Assert.Equal("[1,0.2140411,0,1]", Property("Birch", "baseColor"));
        Assert.Equal("[0.2140411,0.2140411,0.2140411]", Property("Birch", "trunkColor"));
        Assert.Equal("0.25", Property("Birch", "alphaCutoff"));
        Assert.Equal("Mask", birch.GetProperty("alphaMode").GetString());
        Assert.True(birch.GetProperty("doubleSided").GetBoolean());
        Assert.False(birch.TryGetProperty("ignoreVertexColor", out _));
    }

    [Fact]
    public void AFlatColorGoesWithoutTheTexture()
    {
        Assert.Equal("False", Property("Shrub", "leafTextured"));
        Assert.Equal("[0,0,1]", Property("Shrub", "trunkVariation"));
        Assert.Equal("[1,1,1,1]", Property("Flowers", "baseColor"));
        Assert.Contains("material: Foliage Shrub: the emission is not converted", m_Scene.Report);
    }

    [Fact]
    public void WaterHasTheColorOfDeepWaterAndItsOpacity()
    {
        Assert.Equal("Blend", m_Scene.Materials["Pond"].GetProperty("alphaMode").GetString());
        Assert.Equal("[0,0.2140411,1,0.9]", Property("Pond", "baseColor"));
        Assert.Equal("0.9", Property("Pond", "opacity"));
        Assert.Equal("[1,0,0,1]", Property("Crystal", "baseColor")); // a clear solid with the same two colors
        Assert.DoesNotContain(m_Scene.Report, line => line.Contains("Crystal"));
        Assert.Contains("material: Water Pond: the color of deep water is converted; the color of shallow water, the foam and the waves are not", m_Scene.Report);
    }

    [Fact]
    public void ADenseSurfaceWithALongFadeIsHiddenAndNamed()
    {
        Assert.All(["Glow", "Haze", "Pane", "Smoke"], name => Assert.Contains("meshPrimitive = Cube", m_Scene.Entities[name]));
        Assert.Equal(["Fog", "StockFog"], m_Scene.Entities.Where(entity => entity.Value.Contains("MeshRenderer.enabled = false")).Select(entity => entity.Key));
        Assert.Equal(["mesh.hidden: Fog: Assets/Materials/Fog.mat: the surface fades over 25 m", "mesh.hidden: StockFog: Assets/Materials/StockFog.mat: the surface fades over 30 m"],
            m_Scene.Report.Where(line => line.StartsWith("mesh.", StringComparison.Ordinal)).Select(line => line[..line.IndexOf(" in front", StringComparison.Ordinal)]));
    }

    [Fact]
    public void AnEntryAboutASettingHasOnlyItsDetail()
    {
        List<JsonElement> settings = m_Scene.Entries.FindAll(entry => entry.GetProperty("kind").GetString() == "material");
        Assert.NotEmpty(settings);
        Assert.All(settings, entry => Assert.False(entry.TryGetProperty("where", out _) || entry.TryGetProperty("reason", out _)));
    }
}
