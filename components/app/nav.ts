import {
  ListChecks, BarChart3, User, Settings, Bot, type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  group: 'workspace' | 'activity' | 'account';
}

export const NAV_ITEMS: NavItem[] = [
  { href: '/autopilot', label: 'Autopilot', icon: Bot, group: 'workspace' },
  { href: '/applications', label: 'Resultat', icon: ListChecks, group: 'workspace' },
  { href: '/insights', label: 'Insikter', icon: BarChart3, group: 'activity' },
  { href: '/profile', label: 'Profil', icon: User, group: 'account' },
  { href: '/settings', label: 'Inställningar', icon: Settings, group: 'account' },
];

export function isActive(pathname: string, href: string): boolean {
  return href === '/' ? pathname === '/' : pathname.startsWith(href);
}
