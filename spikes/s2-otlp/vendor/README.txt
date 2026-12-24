Vendored for the NEXUS S-2 spike ONLY (not production code).
otlp-proto-root.cjs is build/src/generated/root.js from @opentelemetry/otlp-transformer@0.57.2 (Apache-2.0,
see LICENSE-opentelemetry-js.txt): protobufjs static code generated from the official opentelemetry-proto
definitions, used here solely for its request .decode() functions, which current otlp-transformer no longer ships.
Production recommendation: generate decoders from a PINNED copy of opentelemetry-proto at build time (pbjs).
