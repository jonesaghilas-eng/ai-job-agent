import {
  LayoutDashboard, Briefcase, ListChecks, BellRing, History, BarChart3, MessagesSquare, FileText, User, Settings, Rocket, type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  group: 'main' | 'account';
}

export const NAV_ITEMS: NavItem[] = [
  { href: '/', label: 'Overview', icon: LayoutDashboard, group: 'main' },
  { href: '/onboarding', label: 'Get started', icon: Rocket, group: 'main' },
  { href: '/jobs', label: 'Job board', icon: Briefcase, group: 'main' },
  { href: '/applications', label: 'Applications', icon: ListChecks, group: 'main' },
  { href: '/waitpoints', label: 'Waitpoints', icon: BellRing, group: 'main' },
  { href: '/interview', label: 'Interview prep', icon: MessagesSquare, group: 'main' },
  { href: '/documents', label: 'Documents', icon: FileText, group: 'main' },
  { href: '/runs', label: 'Runs', icon: History, group: 'main' },
  { href: '/insights', label: 'Insights', icon: BarChart3, group: 'main' },
  { href: '/profile', label: 'Profile', icon: User, group: 'account' },
  { href: '/settings', label: 'Settings', icon: Settings, group: 'account' },
];

export function isActive(pathname: string, href: string): boolean {
  return href === '/' ? pathname === '/' : pathname.startsWith(href);
}
