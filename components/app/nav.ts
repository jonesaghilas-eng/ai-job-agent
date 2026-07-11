import {
  LayoutDashboard, ListChecks, History, BarChart3, User, Settings, Target, Play, type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  group: 'workspace' | 'activity' | 'account';
}

export const NAV_ITEMS: NavItem[] = [
  { href: '/', label: 'Översikt', icon: LayoutDashboard, group: 'workspace' },
  { href: '/session', label: 'Kör agenten', icon: Play, group: 'workspace' },
  { href: '/applications', label: 'Ansökningar', icon: ListChecks, group: 'workspace' },
  { href: '/onboarding', label: 'Strategi', icon: Target, group: 'workspace' },
  { href: '/runs', label: 'Historik', icon: History, group: 'activity' },
  { href: '/insights', label: 'Insikter', icon: BarChart3, group: 'activity' },
  { href: '/profile', label: 'Profil', icon: User, group: 'account' },
  { href: '/settings', label: 'Inställningar', icon: Settings, group: 'account' },
];

export function isActive(pathname: string, href: string): boolean {
  return href === '/' ? pathname === '/' : pathname.startsWith(href);
}
