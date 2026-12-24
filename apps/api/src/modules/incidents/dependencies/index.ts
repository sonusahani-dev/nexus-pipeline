// Public surface of the service-dependency submodule (re-exported by incidents/index.ts). Task 3.11 (correlation) uses effectiveDependencies.
export { effectiveDependencies, isEffective, effectiveSql, type EffectiveDependency, type EdgeFacts } from './effective.js';
export { MIN_OBSERVATIONS, OBSERVATION_TTL_DAYS } from './constants.js';
export { DependencyJobsModule, DependenciesApiModule } from './dependencies.module.js';
