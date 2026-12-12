# Whole-worker control experiment

This uses the real production resource-audit workload, local PostgreSQL,
existing GTFS fixtures and test suite. On each architecture, it measures the
unchanged worker, then two cumulative modifications applied to the CI
checkout only: reuse the timezone formatter and service-date sets shared by
identical calendars, then index matching candidates above a size threshold.
The worktree modifications are never committed. Each configuration uses a
fresh disposable database. Functional report counters must be equivalent;
one execution per scenario is diagnostic, not a statistically strong gate.
