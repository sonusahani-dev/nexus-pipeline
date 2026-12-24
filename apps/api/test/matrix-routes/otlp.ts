import type { Route } from './types.js';
import { credential } from './types.js';

/** Credential-scoped OTLP receiver routes (tasks 3.3, 3.14, 3.15): Bearer project key, no session, no CSRF. */
export const ROUTES: Route[] = [
  credential('POST', '/otlp/v1/logs'),
  credential('POST', '/otlp/v1/metrics'),
];
