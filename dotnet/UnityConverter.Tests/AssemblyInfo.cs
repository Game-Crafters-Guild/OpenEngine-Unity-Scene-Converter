// The converter keeps the state of a run in static fields (G, LeftOutParts), so two tests never run at the same time.
[assembly: Xunit.CollectionBehavior(DisableTestParallelization = true)]
