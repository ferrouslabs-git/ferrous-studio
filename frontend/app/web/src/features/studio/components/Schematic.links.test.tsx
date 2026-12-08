// @vitest-environment jsdom
//
// A linked element that is not a text token -- an icon, a search box --
// behaves like a linked nav item (FS-REQ-113): in the editor one click
// selects it and a double click follows its link; in preview one click
// follows. Clicks need a real tree, so this file pays for a DOM.
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComponentNode, ElementNode, LinkTarget } from "../model/types";
import { Schematic, SchematicChrome, SchematicEdit } from "./Schematic";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const noop = () => undefined;
const edit = new Proxy({}, { get: () => noop }) as unknown as SchematicEdit;
const link = { pageId: "p2" } as LinkTarget;

const icon: ElementNode = { id: "i1", type: "icon", label: "", pos: "a0", data: { icon: "star", x: "10", y: "10" } };
const canvas: ComponentNode = { id: "c1", type: "canvas", label: "Canvas", pos: "a0", shape: "plain", layout: "fixed", elements: [icon] };

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function renderIcon(followOnClick: boolean) {
  const onFollow = vi.fn();
  const onSelectElement = vi.fn();
  const chrome: SchematicChrome = {
    selected: null,
    editing: null,
    linkOf: () => link,
    followOnClick,
    onSelectElement,
    onFollow,
  };
  act(() => root.render(<Schematic cmp={canvas} defs={[]} chrome={chrome} edit={followOnClick ? undefined : edit} />));
  const box = host.querySelector<HTMLElement>(".ui-icon-el");
  if (!box) throw new Error("icon not rendered");
  return { box, onFollow, onSelectElement };
}

const fire = (el: HTMLElement, type: "click" | "dblclick") =>
  act(() => {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: type === "dblclick" ? 2 : 1 }));
  });

describe("linked icons", () => {
  it("select on a click and follow on a double click in the editor", () => {
    const { box, onFollow, onSelectElement } = renderIcon(false);
    fire(box, "click");
    expect(onSelectElement).toHaveBeenCalledWith("el:i1", null);
    expect(onFollow).not.toHaveBeenCalled();
    fire(box, "dblclick");
    expect(onFollow).toHaveBeenCalledWith(link);
  });

  it("follow on a single click in preview", () => {
    const { box, onFollow, onSelectElement } = renderIcon(true);
    fire(box, "click");
    expect(onFollow).toHaveBeenCalledWith(link);
    expect(onSelectElement).not.toHaveBeenCalled();
  });
});
