// Integration tests for runScript: the produce/send words driving the
// receive/produce protocol, nudgeBox parameter resolution re-expressed as
// produce (including stack-fed parameters), and script-run undo.

import { describe, expect, it } from "vitest";
import { addChild, createRoot, setNextId } from "../src/model.js";
import type { RegularBox } from "../src/model.js";
import { undoBox } from "../src/history.js";
import { runScript } from "../src/script.js";

function world(): RegularBox {
  setNextId(1);
  const root = createRoot();
  root.w = 800;
  root.h = 600;
  return root;
}

function withPolicy(parent: RegularBox, title: string, policy: string, text = ""): RegularBox {
  const box = addChild(parent, title);
  box.text = text;
  const policyChild = addChild(box, "channelPolicy");
  policyChild.text = policy;
  return box;
}

describe("produce / send", () => {
  it("pops the focused stack into a selected cell", () => {
    const root = world();
    const stack = withPolicy(root, "s", "stack", "a\nb");
    const cell = withPolicy(root, "c", "cell", "old");

    runScript("produce send", root, root.id, new Set([cell.id]), stack.id);
    expect(cell.text).toBe("b");
    expect(stack.text).toBe("a");

    runScript("produce send", root, root.id, new Set([cell.id]), stack.id);
    expect(cell.text).toBe("a");
    expect(stack.text).toBe("");
  });

  it("underflow leaves the register empty and send is a no-op", () => {
    const root = world();
    const stack = withPolicy(root, "s", "stack", "");
    const cell = withPolicy(root, "c", "cell", "untouched");

    runScript("produce send", root, root.id, new Set([cell.id]), stack.id);
    expect(cell.text).toBe("untouched");
  });

  it("two produces in one run pop two different items (eager ops)", () => {
    const root = world();
    const stack = withPolicy(root, "s", "stack", "1\n2");
    const cell = withPolicy(root, "c", "cell");

    // Second produce/send overwrites the cell with the deeper item.
    runScript("produce send produce send", root, root.id, new Set([cell.id]), stack.id);
    expect(cell.text).toBe("1");
    expect(stack.text).toBe("");
  });

  it("send to a stack pushes; send to a plain box discards", () => {
    const root = world();
    const source = withPolicy(root, "src", "cell", "value");
    const sink = withPolicy(root, "snk", "stack", "base");
    const plain = addChild(root, "p");
    plain.text = "keep";

    runScript("produce send", root, root.id, new Set([sink.id, plain.id]), source.id);
    expect(sink.text).toBe("base\nvalue");
    expect(plain.text).toBe("keep");
    expect(source.text).toBe("value"); // a cell yields without consuming
  });

  it("produce resolves a focused pointer to its target", () => {
    const root = world();
    const stack = withPolicy(root, "s", "stack", "top");
    const cell = withPolicy(root, "c", "cell");
    const alias = addChild(root, "alias");
    // Rebuild the alias as a pointer to the stack.
    root.children[root.children.length - 1] = {
      title: "alias",
      box: {
        id: alias.id, display: "window", parent: root,
        x: 0, y: 0, w: 10, h: 10,
        pointerToId: stack.id, undoStack: [], redoStack: [],
      },
    };
    const aliasId = alias.id;

    runScript("produce send", root, root.id, new Set([cell.id]), aliasId);
    expect(cell.text).toBe("top");
    expect(stack.text).toBe("");
  });
});

describe("nudgeBox parameters via produce", () => {
  function mover(root: RegularBox): { scriptBox: RegularBox; target: RegularBox } {
    const scriptBox = addChild(root, "mover");
    scriptBox.text = "nudgeBox";
    const target = addChild(root, "target");
    target.x = 100;
    target.y = 50;
    return { scriptBox, target };
  }

  it("a plain parameter box still yields its text (produce-at-rest)", () => {
    const root = world();
    const { scriptBox, target } = mover(root);
    const dx = addChild(scriptBox, "dx");
    dx.text = "15";

    runScript("nudgeBox", root, root.id, new Set([target.id]), null, scriptBox.id);
    expect(target.x).toBe(115);
    expect(target.y).toBe(50);
    expect(dx.text).toBe("15"); // not consumed
  });

  it("a stack parameter box feeds successive invocations", () => {
    const root = world();
    const { scriptBox, target } = mover(root);
    const dx = withPolicy(scriptBox, "dx", "stack", "10\n20");

    runScript("nudgeBox", root, root.id, new Set([target.id]), null, scriptBox.id);
    expect(target.x).toBe(120); // popped 20
    expect(dx.text).toBe("10");

    runScript("nudgeBox", root, root.id, new Set([target.id]), null, scriptBox.id);
    expect(target.x).toBe(130); // popped 10
    expect(dx.text).toBe("");

    runScript("nudgeBox", root, root.id, new Set([target.id]), null, scriptBox.id);
    expect(target.x).toBe(130); // underflow: default 0, no move
  });

  it("a cycle parameter box loops through its values without consuming them", () => {
    const root = world();
    const { scriptBox, target } = mover(root);
    const dx = withPolicy(scriptBox, "dx", "cycle", "10\n20");

    runScript("nudgeBox", root, root.id, new Set([target.id]), null, scriptBox.id);
    expect(target.x).toBe(110); // line 1
    runScript("nudgeBox", root, root.id, new Set([target.id]), null, scriptBox.id);
    expect(target.x).toBe(130); // line 2
    runScript("nudgeBox", root, root.id, new Set([target.id]), null, scriptBox.id);
    expect(target.x).toBe(140); // wrapped back to line 1

    expect(dx.text).toBe("10\n20"); // never consumed
    const cursor = dx.children.find(c => c.title === "next");
    expect(cursor).toBeDefined(); // the cursor was reified as a child box
  });

  it("a non-numeric producer is skipped and the lexical walk continues", () => {
    const root = world();
    const outerDx = addChild(root, "dx");
    outerDx.text = "7";
    const { scriptBox, target } = mover(root);
    const innerDx = addChild(scriptBox, "dx");
    innerDx.text = "not a number";

    runScript("nudgeBox", root, root.id, new Set([target.id]), null, scriptBox.id);
    expect(target.x).toBe(107); // outer dx won
  });
});

describe("script runs and undo", () => {
  it("one run records one batch; undo restores both the move and the pop", () => {
    const root = world();
    const scriptBox = addChild(root, "mover");
    scriptBox.text = "nudgeBox";
    const dx = withPolicy(scriptBox, "dx", "stack", "10\n20");
    const target = addChild(root, "target");
    target.x = 100;

    runScript("nudgeBox", root, root.id, new Set([target.id]), null, scriptBox.id);
    expect(target.x).toBe(120);
    expect(dx.text).toBe("10");
    expect(root.undoStack).toHaveLength(1);

    undoBox(root, root, root.id);
    expect(target.x).toBe(100);
    expect(dx.text).toBe("10\n20"); // the pop was undone too
  });
});
