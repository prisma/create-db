/**
 * What the success page needs: the ids for its Console link, without their
 * prefixes, and the name of the workspace the database is in.
 */
export type ClaimedProject = {
  workspaceId: string;
  workspaceName: string;
  databaseId: string;
};

// Prisma project ids, such as `proj_...` or a bare cuid.
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * GET a project, or one of its sub-resources, with the user's token. The
 * project id comes from the callback URL, so only an id-shaped value can
 * reach the request URL.
 */
function getProjectWithUserToken(
  projectID: string,
  subPath: "" | "/databases",
  accessToken: string
) {
  if (!PROJECT_ID_PATTERN.test(projectID)) {
    return Promise.reject(new Error("Invalid project ID"));
  }
  const url = `https://api.prisma.io/v1/projects/${encodeURIComponent(projectID)}${subPath}`;
  return fetch(url, {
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
  const databasesRes = await getProjectWithUserToken(
    projectID,
    "/databases",
    accessToken
  );
  const databases = (await databasesRes.json()) as {
    data?: Array<{ id?: string }>;
  };
  return (databases.data?.[0]?.id ?? "").replace(/^db_/, "");
}

/**
 * Reads the workspace and database ids of a project that was just claimed,
 * with the signed-in user's token. Never throws: the claim is done, so a
 * failed lookup must not lose its event or show an error. A value that could
 * not be read is empty: without an id the success page links to the Console's
 * start page, and without a name it names no workspace.
 */
export async function readClaimedProject(
  projectID: string,
  accessToken: string
): Promise<ClaimedProject> {
  let workspaceId = "";
  let workspaceName = "";
  let databaseId = "";
  try {
    const projectDetailsRes = await getProjectWithUserToken(
      projectID,
      "",
      accessToken
    );
    const projectDetails = (await projectDetailsRes.json()) as {
      data?: { workspace?: { id?: string; name?: string } };
    };
    workspaceId = (projectDetails.data?.workspace?.id ?? "").replace(
      /^wksp_/,
      ""
    );
    workspaceName = projectDetails.data?.workspace?.name ?? "";
    databaseId = await readDatabaseId(projectID, accessToken);
  } catch {
    console.error("Failed to read the ids of a claimed project");
  }

  return { workspaceId, workspaceName, databaseId };
}

/**
 * The project, when it is already in the signed-in user's workspace: a
 * database claimed earlier, whose claim link was opened again. `null` only
 * when the API says the project is not there (404 or 403); any other failure
 * throws, so the caller does not mistake it for absence.
 */
export async function findProjectInAccount(
  projectID: string,
  accessToken: string
): Promise<ClaimedProject | null> {
  const projectDetailsRes = await getProjectWithUserToken(
    projectID,
    "",
    accessToken
  );
  if (projectDetailsRes.status === 404 || projectDetailsRes.status === 403) {
    return null;
  }
  if (!projectDetailsRes.ok) {
    throw new Error(
      `Project lookup failed - Status: ${projectDetailsRes.status}`
    );
  }
  const projectDetails = (await projectDetailsRes.json()) as {
    data?: { workspace?: { id?: string; name?: string } };
  };
  const workspaceId = (projectDetails.data?.workspace?.id ?? "").replace(
    /^wksp_/,
    ""
  );
  if (!workspaceId) {
    throw new Error("Project lookup returned no workspace");
  }

  let databaseId = "";
  try {
    databaseId = await readDatabaseId(projectID, accessToken);
  } catch {
    // The success page links to the workspace without it.
  }
  return {
    workspaceId,
    workspaceName: projectDetails.data?.workspace?.name ?? "",
    databaseId,
  };
}
