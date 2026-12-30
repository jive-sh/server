import { v, type Infer } from "convex/values";

/** A portable description of a field. No defaults, credentials, callbacks or executable validators leave the index. */
export const completionField = v.object({
  name: v.string(),
  input: v.union(
    v.object({ _tag: v.literal("FreeText") }),
    v.object({ _tag: v.literal("Choice"), options: v.array(v.string()) }),
    v.object({ _tag: v.literal("Number") }),
    v.object({ _tag: v.literal("Boolean") }),
    v.object({ _tag: v.literal("Json") }),
  ),
});
export type CompletionField = Infer<typeof completionField>;

/** Workflow inputs are kept with the existing workflow catalog so each release is fetched and parsed once. */
export const completionMetadata = v.union(
  v.object({ kind: v.literal("abstraction"), version: v.string(), inputs: v.array(completionField) }),
  v.object({ kind: v.literal("connector"), version: v.string(), methods: v.array(v.object({ id: v.string(), inputs: v.array(completionField) })) }),
  v.object({ kind: v.literal("unavailable"), version: v.string() }),
);
export type CompletionMetadata = Infer<typeof completionMetadata>;

/** An unsupported field never invalidates another package or injects a new line into the shell's completion protocol. */
export const completionIdentifier = (name: string) => /^[A-Za-z0-9_][A-Za-z0-9._-]{0,255}$/.test(name);
export const publicInputs = (fields: CompletionField[]): CompletionField[] =>
  fields
    .filter(({ name }) => completionIdentifier(name))
    .slice(0, 256)
    .map(({ name, input }) => {
      if (input._tag !== "Choice") return { name, input };
      const options = input.options.filter((word) => /^[a-zA-Z0-9_./@:+-]{1,256}$/.test(word)).slice(0, 512);
      return options.length > 0 ? { name, input: { _tag: "Choice", options } } : { name, input: { _tag: "FreeText" } };
    });
