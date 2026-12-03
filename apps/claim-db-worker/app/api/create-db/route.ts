import { NextResponse } from "next/server";
import { createTemporaryDatabase } from "@/lib/create-database";

export async function POST() {
  try {
    const created = await createTemporaryDatabase({
      region: "us-east-1",
      utmSource: "drop",
    });

    return NextResponse.json(created);
  } catch (error) {
    console.error("Error:", error);
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json(
      { error: "Failed to create database", details: errorMessage },
      { status: 500 }
    );
  }
}
