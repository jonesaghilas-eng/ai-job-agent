/**
 * Pilot gate compatibility shims.  These functions do NOT accept environment
 * variables as authority; they only verify a signed EngineCapability.  Callers
 * that need a runtime readiness signal without a per-task capability should use
 * `lib/engine-capability.ts::{stagehand,skyvern}RuntimeEnabled` instead.
 */
import {
  stagehandCapabilityEnabled,
  skyvernCapabilityEnabled,
  STAGEHAND_PILOT_VERSION,
  SKYVERN_PILOT_VERSION,
  type EngineCapability,
} from './engine-capability';

export { STAGEHAND_PILOT_VERSION, SKYVERN_PILOT_VERSION };

/**
 * @deprecated use stagehandCapabilityEnabled with a verified capability, or
 * stagehandRuntimeEnabled for a runtime readiness check.
 */
export function stagehandPilotEnabled(capability?: EngineCapability): boolean {
  return stagehandCapabilityEnabled(capability);
}

/**
 * @deprecated use skyvernCapabilityEnabled with a verified capability, or
 * skyvernRuntimeEnabled for a runtime readiness check.
 */
export function skyvernPilotEnabled(capability?: EngineCapability): boolean {
  return skyvernCapabilityEnabled(capability);
}
