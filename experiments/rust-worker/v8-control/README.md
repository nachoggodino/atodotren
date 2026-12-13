# ARM64 memory tuning control

Run the existing worker-resource workload against five configurations on one
ARM64 host, bracketing the candidates with two unmodified reference runs.
The timezone formatter is lazy so explicit-date workloads never initialize
ICU unnecessarily. V8 semi-space controls are applied only to the audit
process and its worker children, not npm builds. All modifications are
transient on the runner. No production config or Docker command is changed.
The candidate with the smaller heap is not automatically acceptable:
compare CPU, peak RSS, post-GC RSS, and functional counters.
