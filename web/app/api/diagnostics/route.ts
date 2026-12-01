import { NextResponse } from "next/server";
import { readCachedReport } from "@/lib/diagnostics";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ report: readCachedReport() });
}
