import { WorkspaceNav } from '@/components/autopilot/workspace-nav';

export default function AutopilotLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-[1500px]">
      <WorkspaceNav />
      {children}
    </div>
  );
}
