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
    return NextResponse.json(
      { error: "Failed to create database" },
      { status: 500 }
    );
  }
}
