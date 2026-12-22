import { describe, expect, it } from "vitest";
import { repairSvgDataUri } from "../src/core/svg-repair";

const toUri = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
const fromUri = (uri: string) => Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64").toString("utf8");
const parses = (uri: string) => {
  const doc = new DOMParser().parseFromString(fromUri(uri), "image/svg+xml");
  return (
    doc.documentElement.localName === "svg" &&
    doc.documentElement.namespaceURI === "http://www.w3.org/2000/svg" &&
    doc.getElementsByTagName("parsererror").length === 0
  );
};

describe("repairSvgDataUri", () => {
  it("leaves a well-formed SVG, and anything that is not an SVG, exactly as it was", () => {
    const good = toUri('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><text>数据</text></svg>');
    expect(repairSvgDataUri(good)).toBe(good);
    const png = "data:image/png;base64,iVBORw0KGgo=";
    expect(repairSvgDataUri(png)).toBe(png);
    const notSvg = toUri("just some text");
    expect(repairSvgDataUri(notSvg)).toBe(notSvg);
  });

  it("makes strict XML of the SVGs an agent writes by hand", () => {
    const broken = {
      noNamespace: '<svg width="40" height="20"><text x="2" y="15">A</text></svg>',
      bareAmpersand: '<svg xmlns="http://www.w3.org/2000/svg"><text>预处理 & 划分</text></svg>',
      htmlEntity: '<svg xmlns="http://www.w3.org/2000/svg"><text>A&nbsp;B</text></svg>',
      blankLinesBeforeDeclaration: '\n\n<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>',
      unclosedGroup: '<svg xmlns="http://www.w3.org/2000/svg"><g><rect width="4" height="4"></svg>',
      fenced: '```svg\n<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>\n```',
    };
    for (const [name, svg] of Object.entries(broken)) {
      const before = toUri(svg);
      expect(parses(before), `${name} is broken to begin with`).toBe(false);
      const after = repairSvgDataUri(before);
      expect(after, name).not.toBe(before);
      expect(parses(after), `${name} parses after repair`).toBe(true);
    }
    expect(fromUri(repairSvgDataUri(toUri(broken.bareAmpersand)))).toContain("预处理 &amp; 划分");
  });
});
