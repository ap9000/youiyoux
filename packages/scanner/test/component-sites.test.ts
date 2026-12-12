import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { parseModule } from "../src/parse.ts";
import { RouteIndex } from "../src/routes.ts";
import { parseAstro } from "../src/inventory/astro.ts";
import { jsxClassAttribute, parseExpression } from "../src/inventory/classes.ts";
import { ProjectPass, readProject } from "../src/inventory/collect.ts";
import { collectComponents } from "../src/inventory/components.ts";
import { loadInventoryTarget } from "../src/inventory/target.ts";
import { readStylesheet } from "../src/inventory/theme.ts";

vi.mock("node:fs/promises", () => ({ glob: undefined, readFile: vi.fn() }));
vi.mock("../src/inventory/target.ts", () => ({ loadInventoryTarget: vi.fn(), readJson: vi.fn() }));
vi.mock("../src/inventory/collect.ts", async (original) => ({
  ...await original<typeof import("../src/inventory/collect.ts")>(), readProject: vi.fn(), pathAliases: async () => [],
}));
vi.mock("../src/inventory/classes.ts", async (original) => {
  const classes = await original<typeof import("../src/inventory/classes.ts")>();
  return { ...classes, jsxClassAttribute: vi.fn(classes.jsxClassAttribute), parseExpression: vi.fn(classes.parseExpression) };
});

function project() {
  vi.clearAllMocks();
  const pass = new ProjectPass({
    id: "demo", root: "/fixture", label: "demo", files: [], include: [], exclude: [], templates: [], specimenCss: null,
    tsconfig: "tsconfig.json", routes: { strategy: "none", appDir: "app", map: [], shell: [] }, routeSource: "none",
  });
  vi.mocked(loadInventoryTarget).mockResolvedValue(pass.target);
  pass.routes = new RouteIndex();
  vi.mocked(readProject).mockResolvedValue(pass);
  return pass;
}

test("a class kit reads each JSX element and Astro expression once, regardless of the number of classes", async () => {
  const pass = project();
  const css = ".ui-button { padding: 1px }" + Array.from({ length: 60 }, (_, i) => `.ui-tag${i} { padding: 1px }`).join("\n");
  pass.sheets.push(await readStylesheet("kit.css", css));
  pass.classKits();
  const jsx = '<button className="ui-button ui-tag1 ui-button">Go</button>\n<button className="ui-button" disabled />';
  const source = '\n  <p class:list={["ui-button", "ui-tag2"]}>Hello</p><br />';
  const astro = await parseAstro("a.astro", source);
  vi.mocked(readFile).mockResolvedValue(source);
  pass.modules.set("b.tsx", await parseModule("b.tsx", `<>\n${jsx}\n</>`));
  pass.modules.set("a.astro", astro.module);
  pass.astro.set("a.astro", astro);

  const { components } = await collectComponents("/fixture");
  const sites = (name: string) => components.find((c) => c.definition.name === name)!.sites;
  expect(components).toHaveLength(61);
  expect(sites(".ui-button").map((s) => s.snippet)).toEqual([source.trim().replace("<br />", ""), ...jsx.split("\n")]);
  expect(sites(".ui-button")[2]!.props).toMatchObject({ disabled: true });
  expect(sites(".ui-tag1")).toEqual([sites(".ui-button")[1]]);
  expect(sites(".ui-tag2")).toEqual([sites(".ui-button")[0]]);
  expect(sites(".ui-tag3")).toEqual([]);
  expect(jsxClassAttribute).toHaveBeenCalledTimes(2);
  expect(parseExpression).toHaveBeenCalledTimes(1);
  expect(readFile).toHaveBeenCalledTimes(1);
});

test("a chained call records the API invocation once, without copying its arguments into every subsequent callee", async () => {
  const pass = project();
  const owner = await parseModule("notice.tsx", "export function Notice() { return <div/> } export function notify() {}");
  const input = 'import {notify as show} from "./notice"; import * as ui from "./notice";\n' +
    'show("done")' + ".then(step)".repeat(40) + ';\n(ok ? show.success : show.error)("test");\nui.notify.success("ok");';
  pass.modules.set("notice.tsx", owner);
  pass.modules.set("caller.ts", await parseModule("caller.ts", input));
  const symbol = { kind: "symbol", file: "notice.tsx", name: "notify" };
  Object.assign(pass, { graph: {
    resolveExport: () => symbol,
    resolveLocal: (_module: unknown, name: string) => name === "ui" ? { kind: "namespace", file: symbol.file } : symbol,
    resolveSpecifier: () => ({ kind: "file", file: symbol.file }),
  } });
  await pass.reactDefinitions();
  const { components } = await collectComponents("/fixture");
  expect(components[0]!.calls[0]!.sites.map((site) => site.snippet)).toEqual(['show("done")', '(ok ? show.success : show.error)("test")', 'ui.notify.success("ok")']);
});

test("dependency parsing never materializes the growing callees of a chain", async () => {
  const root = (await parseModule("seed.ts", ""))!.root.root();
  const proto: typeof root = Object.getPrototypeOf(root);
  const text = vi.spyOn(proto, "text");
  try {
    const module = await parseModule("chain.ts", 'require("./c").then(step).then(step); import("./x")');
    expect(module!.dynamicSpecifiers).toEqual(["./c", "./x"]);
    expect(text.mock.contexts.some((node) => (node as typeof root).kind() === "member_expression")).toBe(false);
  } finally {
    text.mockRestore();
  }
});
