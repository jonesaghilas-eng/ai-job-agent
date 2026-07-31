import { ApplicationReportPage } from './report-page';

export const dynamic = 'force-dynamic';

export default async function ApplicationReportRoute({ params }: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await params;
  return <ApplicationReportPage jobId={jobId} />;
}
