# @origo/harness

The bundle an Origo / Grótta DeepSeek Harness profile lists. Its `cordis.patch.yml` switches off DeepSeek telemetry, makes Grótta the default model, applies the Grótta brand, swaps in compaction without the model-switch check, and adds the Artifact tab and the artifacts MCP server. Per-organisation settings come from the profile's `artifact-sharing.json`, written by `@origo/installer`.

`origo.dshCompat` in `package.json` is the range of DeepSeek Harness versions this release is tested with; the installer refuses to install outside it.
