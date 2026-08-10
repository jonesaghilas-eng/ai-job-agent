/**
 * Engine capability gate for the worker.
 *
 * This module does NOT accept environment variables as authority.  It only
 * verifies a signed EngineCapability bound to the current task, worker, lease
 * and fence.  The private key lives in the control plane; the worker only needs
 * the public key.
 */
export {
  STAGEHAND_PILOT_VERSION,
  SKYVERN_PILOT_VERSION,
  stagehandRuntimeEnabled,
  skyvernRuntimeEnabled,
} from '../../../lib/engine-capability';
export {
  stagehandEngineEnabled,
  skyvernEngineEnabled,
  requestEngineCapability,
  buildEngineCapabilityContext,
  decodeEngineCapability,
} from './engine-gate.js';
