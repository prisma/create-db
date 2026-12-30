"use client";

import React, { createContext, useCallback, useContext, useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { cookieUtils } from "@/lib/utils";
import { sendAnalyticsEvent } from "@/lib/analytics-client";
import { errorPath } from "@/lib/error-messages";
import { acqSourceProperties, readAcqSource } from "@/lib/acq-source";
import { useDropContext } from "../contexts/DropContext";

const DB_KEY = "temp_db_info";

export const WEB_DATABASE_CREATED_EVENT = "create_db:web_database_created";

interface DatabaseInfo {
  connectionString: string;
  directConnectionString: string;
  projectId: string;
  databaseId: string;
  expirationTime: number | null;
}

interface DatabaseContextType {
  dbInfo: DatabaseInfo;
  loading: boolean;
  setLoading: (loading: boolean) => void;
  refreshDatabase: () => Promise<void>;
  clearDatabase: () => void;
}

const DatabaseContext = createContext<DatabaseContextType | undefined>(
  undefined
);

export const useDatabase = () => {
  const context = useContext(DatabaseContext);
  if (!context) {
    throw new Error("useDatabase must be used within a DatabaseProvider");
  }
  return context;
};

interface DatabaseProviderProps {
  children: React.ReactNode;
}

/** The create-db worker's response, as far as this context reads it. */
interface CreateDatabaseResponse {
  projectId?: string;
  databaseId?: string;
  response?: {
    data?: {
      database?: {
        connectionString: string;
        directConnection?: { user: string; pass: string; host: string };
      };
    };
  };
}

const CLAIM_WINDOW_DAYS = 3;
const CLAIM_WINDOW_MS = CLAIM_WINDOW_DAYS * 24 * 60 * 60 * 1000;

const saveToCookie = (data: DatabaseInfo) => {
  cookieUtils.set(DB_KEY, JSON.stringify(data), CLAIM_WINDOW_DAYS);
};

const loadFromCookie = (): Partial<DatabaseInfo> | null => {
  try {
    const stored = cookieUtils.get(DB_KEY);
    if (!stored) return null;
    const data = JSON.parse(stored);
    return Date.now() > data.expirationTime ? null : data;
  } catch {
    return null;
  }
};

export const DatabaseProvider = ({ children }: DatabaseProviderProps) => {
  const [dbInfo, setDbInfo] = useState<DatabaseInfo>({
    connectionString: "",
    directConnectionString: "",
    projectId: "",
    databaseId: "",
    expirationTime: null,
  });
  const [loading, setLoading] = useState(true);
  const router = useRouter();
  const { setIsLoading } = useDropContext();

  const clearDatabase = () => {
    cookieUtils.remove(DB_KEY);
    setDbInfo({
      connectionString: "",
      directConnectionString: "",
      projectId: "",
      databaseId: "",
      expirationTime: null,
    });
  };

  const refreshDatabase = useCallback(async () => {
    setLoading(true);
    setIsLoading(true);
    try {
      const response = await fetch("/api/create-db", { method: "POST" });
      if (!response.ok)
        throw new Error(`HTTP error! status: ${response.status}`);

      const result = (await response.json()) as CreateDatabaseResponse;
      const db = result.response?.data?.database;

      if (db) {
        const directConnString = db.directConnection
          ? `postgresql://${db.directConnection.user}:${db.directConnection.pass}@${db.directConnection.host}?sslmode=require`
          : "";

        const newDbInfo = {
          projectId: result.projectId ?? "",
          connectionString: db.connectionString,
          directConnectionString: directConnString,
          expirationTime: Date.now() + CLAIM_WINDOW_MS,
          databaseId: result.databaseId ?? "",
        };

        setDbInfo(newDbInfo);
        saveToCookie(newDbInfo);

        // The CLI reports `create_db:database_created`; a database made in the
        // browser was not reported at all. This event carries the project id
        // and the browser's anonymous id, which the page view event also
        // carries, so a web database can be tied to the page the visit landed
        // on and later to its claim. No connection string is sent.
        if (newDbInfo.projectId) {
          void sendAnalyticsEvent(WEB_DATABASE_CREATED_EVENT, {
            "project-id": newDbInfo.projectId,
            ...acqSourceProperties(readAcqSource()),
          });
        }
      }
    } catch {
      router.replace(errorPath("database-not-created"));
    } finally {
      setLoading(false);
      setIsLoading(false);
    }
  }, [router, setIsLoading]);

  useEffect(() => {
    const initializeDatabase = async () => {
      const stored = loadFromCookie();

      if (stored) {
        setDbInfo({
          connectionString: stored.connectionString || "",
          directConnectionString: stored.directConnectionString || "",
          projectId: stored.projectId || "",
          databaseId: stored.databaseId || "",
          expirationTime: stored.expirationTime || null,
        });
        setLoading(false);
        setIsLoading(false);
        return;
      }

      await refreshDatabase();
    };

    initializeDatabase();
  }, [refreshDatabase, setIsLoading]);

  const value = {
    dbInfo,
    loading,
    setLoading,
    refreshDatabase,
    clearDatabase,
  };

  return (
    <DatabaseContext.Provider value={value}>
      {children}
    </DatabaseContext.Provider>
  );
};
