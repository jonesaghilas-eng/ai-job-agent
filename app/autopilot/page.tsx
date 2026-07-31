/**
 * Nexus beta: Autopilot workspace
 *
 * Two tabs: Fetch (Hitta jobb) and Apply (Ansök).
 * No PIPELINE mode — Fetch and Apply are independent.
 */
import { redirect } from 'next/navigation';

export default function AutopilotPage() {
  redirect('/autopilot/fetch');
}
