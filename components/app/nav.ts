import {
  Search, Send, FileText, User, Settings, type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  group: 'autopilot' | 'applications' | 'profile' | 'system';
}

/**
 * Nexus beta: Reduced navigation — four clear sections.
 *
 * Autopilot: separate Fetch and Apply tabs
 * Ansökningar: history, results, and full reports
 * Profil: onboarding, facts, document settings, and integrations
 * System: models, budget, operational status, and advanced permissions
 */
export const NAV_ITEMS: NavItem[] = [
  // Autopilot
  { href: '/autopilot/fetch', label: 'Hitta jobb', icon: Search, group: 'autopilot' },
  { href: '/autopilot/apply', label: 'Ansök', icon: Send, group: 'autopilot' },
  // Ansökningar
  { href: '/applications', label: 'Ansökningar', icon: FileText, group: 'applications' },
  // Profil
  { href: '/profile', label: 'Profil', icon: User, group: 'profile' },
  // System
  { href: '/settings', label: 'System', icon: Settings, group: 'system' },
];

export function isActive(pathname: string, href: string): boolean {
  return href === '/' ? pathname === '/' : pathname.startsWith(href);
}
