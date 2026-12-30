"use client";

import React, { createContext, useContext, useState, ReactNode } from "react";

/** Which button opened the claim page, as its `utm_medium`. */
type ClaimMedium = "claim_button" | "connect_copy";

interface DropContextType {
  projectId: string;
  setProjectId: (projectId: string) => void;
  timeRemaining: number | null;
  setTimeRemaining: (
    time: number | null | ((prev: number | null) => number | null)
  ) => void;
  isLoading: boolean;
  setIsLoading: (loading: boolean) => void;
  handleClaimDatabase: (medium?: ClaimMedium) => void;
}

const DropContext = createContext<DropContextType | undefined>(undefined);

export function DropProvider({ children }: { children: ReactNode }) {
  const [projectId, setProjectId] = useState<string>("");
  const [timeRemaining, setTimeRemaining] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  const handleClaimDatabase = (medium: ClaimMedium = "claim_button") => {
    const claimUrl = `${window.location.origin}/claim?projectID=${projectId}&utm_source=create-db-frontend&utm_medium=${medium}`;
    window.open(claimUrl, "_blank");
    setTimeRemaining(null);
  };

  return (
    <DropContext.Provider
      value={{
        projectId,
        setProjectId,
        timeRemaining,
        setTimeRemaining,
        isLoading,
        setIsLoading,
        handleClaimDatabase,
      }}
    >
      {children}
    </DropContext.Provider>
  );
}

export function useDropContext() {
  const context = useContext(DropContext);
  if (context === undefined) {
    throw new Error("useDropContext must be used within a DropProvider");
  }
  return context;
}
