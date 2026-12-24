// Public surface of the rules module. Other modules import only from here.
export { RulesModule } from './rules.module.js';
export { RulesApiModule } from './rules-api.module.js';
export { CHANNEL_EXISTENCE, type ChannelExistence } from './channel-existence.js';
export { EVALUATORS, type EvalResult, type EvaluableRule, type Evaluator } from './evaluators/index.js';
