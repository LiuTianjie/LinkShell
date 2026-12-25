const HTML_BR_RE = /^<br\s*\/?>$/i;

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
}

function replaceBrNodes(node: MdastNode): void {
  const children = node.children;
  if (!children || children.length === 0) return;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!;
    if (
      child.type === "html" &&
      typeof child.value === "string" &&
      HTML_BR_RE.test(child.value.trim())
    ) {
      children[i] = { type: "break" };
      continue;
    }
    replaceBrNodes(child);
  }
}

/**
 * Safely converts raw `<br>` / `<br/>` / `<br />` HTML nodes in Markdown (commonly emitted inside
 * GFM table cells) into standard mdast `break` nodes (`<br />`) without enabling `rehype-raw`.
 * Inline code spans (`` `<br>` ``) and fenced code blocks are distinct AST node types and remain literal.
 */
export function remarkSafeBreaks() {
  return (tree: MdastNode): void => {
    replaceBrNodes(tree);
  };
}
