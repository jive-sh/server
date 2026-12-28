/** Choices shared by the account preference validators and every client. */
export const APPEARANCE_CHOICES = ["system", "light", "dark"] as const;
export const LOOK_NAMES = ["ink", "slate", "paper", "terminal", "bloom", "bold"] as const;
export const TAB_STYLES = ["flat", "boxed"] as const;

export {
  ORG_MASTER_LABEL,
  ORG_SESSION_LABEL_PREFIX,
  ORG_SESSION_TOKEN_PREFIX,
  deriveOrgMaster,
  deriveOrgSessionToken,
  deriveOrgSessionTokenFromMaster,
} from "./convex/model/orgSessionToken";
