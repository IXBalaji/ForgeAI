import { notFound } from "next/navigation";
import { RunView } from "@/components/run-view";
import { CYCLE_ID_PATTERN } from "@/lib/results-constants";

export const metadata = { title: "Run — ForgeAI" };

export default async function RunPage({ params }: { params: Promise<{ cycleId: string }> }) {
  const { cycleId } = await params;
  if (!CYCLE_ID_PATTERN.test(cycleId)) notFound();
  return <RunView cycleId={cycleId} />;
}
