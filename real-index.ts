import { Option } from "effect";
import { readNpmCompletion, readNpmWorkflowMetadata } from "./convex/model/npmWorkflowArchive";
import { strict as assert } from "node:assert";

const [organization, github, ocean, compute] = await Promise.all([
  readNpmCompletion("jive-abstract-organization", "abstraction", Option.none()),
  readNpmCompletion("jive-connector-github", "connector", Option.none()),
  readNpmCompletion("jive-connector-digitalocean", "connector", Option.none()),
  readNpmWorkflowMetadata("jive-agentic-workflow-compute-check", Option.none()),
]);
console.log("Published declarations", JSON.stringify([organization, github, ocean, compute]));
const org = Option.getOrThrow(organization);
const git = Option.getOrThrow(github);
const digital = Option.getOrThrow(ocean);
assert(org.kind === "abstraction" && org.inputs.some(({name, input}) => name === "hosting" && input._tag === "Choice" && input.options.includes("managed")));
assert(git.kind === "connector" && git.methods.some(m => m.id === "jive-app" && m.inputs.some(f => f.name === "organization")));
assert(digital.kind === "connector" && digital.methods.some(m => m.inputs.some(f => f.name === "region" && f.input._tag === "Choice" && f.input.options.includes("ams3"))));
assert(compute.status === "ready" && compute.workflows.some(w => w.name === "computeCheck" && w.inputs?.some(f => f.name === "requestedBy" && f.input._tag === "FreeText")));
