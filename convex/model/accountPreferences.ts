import { v } from "convex/values";
import { APPEARANCE_CHOICES, LOOK_NAMES, TAB_STYLES } from "../../client-exports";

export const accountPreferenceFields = {
  appearance: v.optional(v.union(...APPEARANCE_CHOICES.map((choice) => v.literal(choice)))),
  theme: v.optional(v.union(...LOOK_NAMES.map((choice) => v.literal(choice)))),
  tabStyle: v.optional(v.union(...TAB_STYLES.map((choice) => v.literal(choice)))),
};
export const accountPreferences = v.object(accountPreferenceFields);
