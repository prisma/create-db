/** The ways to sign in that the claim page can offer. */
export const SIGN_IN_METHODS = ["google", "github", "email", "login"] as const;
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];

export function parseSignInMethod(value: unknown): SignInMethod | undefined {
  return SIGN_IN_METHODS.find((method) => method === value);
}
