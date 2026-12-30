import { expect, test } from "bun:test";
import { publishedConnectMethods } from "../convex/model/npmConnectorInputs";

const archive = (text: string) => new Map([["package/src/identity.ts", new TextEncoder().encode(text)]]);

test("public connector metadata follows declarative method names and omits labels and unrelated constants", () => {
  const files = archive(`
    const PERSONAL = "personal-account";
    export const githubIdentity = {
      signIn: { _tag: "Options", options: [
        { id: PERSONAL, label: "Personal", declaration: { inputs: [] } },
        { id: "jive-app", declaration: { inputs: [{name:"organization",input:{_tag:"FreeText"}}] } }
      ] }
    } as const satisfies ConnectorIdentity;
  `);
  expect(publishedConnectMethods(files)).toEqual([
    { id: "personal-account", inputs: [] },
    { id: "jive-app", inputs: [{ name: "organization", input: { _tag: "FreeText" } }] },
  ]);
});

test("a connector can declare a fixed list of choices in a sibling file", () => {
  const files = archive(`
    import { NFS_REGIONS as regions } from "./regions.js";
    export const oceanIdentity = {
      signIn: { _tag:"Offered", declaration:{inputs:[{name:"region",input:{_tag:"Choice",options:regions}}]} }
    } as const;
  `);
  files.set("package/src/regions.ts", new TextEncoder().encode('export const NFS_REGIONS = ["nyc2","ams3"] as const;'));
  expect(publishedConnectMethods(files)).toEqual([{ id: "default", inputs: [{ name: "region", input: { _tag: "Choice", options: ["nyc2", "ams3"] } }] }]);
});

test("legacy declarations work and executable or unsafe choices are never published", () => {
  expect(publishedConnectMethods(archive("export const identity = {connect:{inputs:[]}};"))).toEqual([{ id: "default", inputs: [] }]);
  for (const value of ['["bad\\nword"]', '(() => { throw Error("must not run") })()']) {
    const files = archive(`export const identity = {connect:{inputs:[{name:"key",input:{_tag:"Choice",options:${value}}}]}};`);
    expect(publishedConnectMethods(files)).toEqual([]);
  }
});
