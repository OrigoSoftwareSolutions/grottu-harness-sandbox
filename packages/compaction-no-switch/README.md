# compaction-no-switch

Local DSH bundle: the stock `@deepseek-ai/dsh-compaction-basic` engine, minus the compaction check
that runs when a request is routed to a different model (`MODEL_SWITCH_COMPACTION_FAILED`).

Kept from stock: between-step pressure compaction (`auto: true`), context-overflow recovery,
`/compact`, all config keys (`thresholdRatio`, `headroomTokens`, `summarizationProvider`,
`summarizationModel`, `modelPolicies`, ...).

Removed: the prepended `agent/request` listener.

Config lives in the profile patch layer under id `compaction-no-switch`.

To undo: remove `@origo/compaction-no-switch` from `dsh.profile.bundles` in the profile's
`package.json`, restore the `compaction-basic` entry in the profile's `cordis.patch.yml`, restart.

Depends on stock internals (0.2.x): `_registerAutomaticCompaction()`, `overflowRetries`,
`overflowAgents`, `warnedPressureConfigTargets`. The module throws at load time if the method is gone.
