# Native runtime test harness

Production Rust code is in [crates/worker-native](../../crates/worker-native). These isolated integration, contract, packaging and resource tests exercise the actual runtime on disposable databases and feeds. They do not authorize deployment or connect to live Neon.

The authoritative functional suite is Native runtime regression. Separate gates cover the production configuration, container packaging, public-feed replay, concurrent resources, dependency security and archive interoperability.

Run individual modules or `bash tests/native-runtime/with-postgres.sh <suite>` for focused local diagnosis after installing npm dependencies and building the locked Rust audit executable. See [TESTING.md](../../TESTING.md) and [the production runbook](../../docs/NATIVE_WORKER.md). Historical prototypes, benchmark variants and migration notes remain recoverable in Git history at 6987a292322d547ebc64d37d65d126297d8214da.
