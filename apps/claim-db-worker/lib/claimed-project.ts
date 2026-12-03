/** The ids the success page links to in the Console, without their prefixes. */
export type ClaimedProject = {
  workspaceId: string;
  databaseId: string;
};

function getWithUserToken(path: string, accessToken: string) {
  return fetch(`https://api.prisma.io/v1${path}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
  });
}

async function readDatabaseId(
  projectID: string,
  accessToken: string
): Promise<string> {
  const databasesRes = await getWithUserToken(
    `/projects/${projectID}/databases`,
    accessToken
  );
  const databases = (await databasesRes.json()) as {
    data?: Array<{ id?: string }>;
  };
  return (databases.data?.[0]?.id ?? "").replace(/^db_/, "");
}

/**
 * Reads the workspace and database ids of a project that was just claimed,
 * with the signed-in user's token.
 */
export async function readClaimedProject(
  projectID: string,
  accessToken: string
): Promise<ClaimedProject> {
  const projectDetailsRes = await getWithUserToken(
    `/projects/${projectID}`,
    accessToken
  );
  const projectDetails = (await projectDetailsRes.json()) as {
    data?: { workspace?: { id?: string } };
  };
  const workspaceId = (projectDetails.data?.workspace?.id ?? "").replace(
    /^wksp_/,
    ""
  );
  const databaseId = await readDatabaseId(projectID, accessToken);

  return { workspaceId, databaseId };
}

/**
 * The project, when it is already in the signed-in user's workspace: a
 * database claimed earlier, whose claim link was opened again. Never throws.
 */
export async function findProjectInAccount(
  projectID: string,
  accessToken: string
): Promise<ClaimedProject | null> {
  try {
    const projectDetailsRes = await getWithUserToken(
      `/projects/${projectID}`,
      accessToken
    );
    if (!projectDetailsRes.ok) {
      return null;
    }
    const projectDetails = (await projectDetailsRes.json()) as {
      data?: { workspace?: { id?: string } };
    };
    const workspaceId = (projectDetails.data?.workspace?.id ?? "").replace(
      /^wksp_/,
      ""
    );
    if (!workspaceId) {
      return null;
    }

    let databaseId = "";
    try {
      databaseId = await readDatabaseId(projectID, accessToken);
    } catch {
      // The success page links to the workspace without it.
    }
    return { workspaceId, databaseId };
  } catch {
    return null;
  }
}
