/** Whose sign-in it is and where the database would go, as the page names them. */
export type Account = {
  email: string;
  workspaceId: string;
  workspaceName: string;
};

/**
 * The account and the workspace an access token is for, from the Management
 * API. Throws when either is missing: without both names the person cannot
 * see what they approve, so the page must not ask.
 */
export async function readAccount(accessToken: string): Promise<Account> {
  const response = await fetch("https://api.prisma.io/v1/me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    throw new Error(`Account lookup failed - Status: ${response.status}`);
  }
  const { data } = (await response.json()) as {
    data?: {
      user?: { email?: string } | null;
      workspace?: { id?: string; name?: string } | null;
    };
  };
  const email = data?.user?.email;
  const workspaceId = data?.workspace?.id?.replace(/^wksp_/, "");
  const workspaceName = data?.workspace?.name;
  if (!email || !workspaceId || !workspaceName) {
    throw new Error("Account lookup returned no account or workspace");
  }
  return { email, workspaceId, workspaceName };
}
