import { notFound, redirect } from "next/navigation";
import { CYCLE_ID_PATTERN } from "@/lib/results-constants";

/** Old per-cycle log URL: the Logs page now shows the selected cycle in `?cycle=` so it can be shared. */
export default async function LogDetailPage({ params }: { params: Promise<{ cycleId: string }> }) {
  const { cycleId } = await params;
  if (!CYCLE_ID_PATTERN.test(cycleId)) notFound();
  redirect(`/logs?cycle=${encodeURIComponent(cycleId)}`);
}
