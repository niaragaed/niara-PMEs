import type { ReactElement, ReactNode } from "react";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

type Props = Record<string, unknown> & { children?: ReactNode };
type Hooks = Record<string, (...args: never[]) => unknown>;
const internals = (React as unknown as Record<string, { H: Hooks | null }>)
  .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

/**
 * Drives a form component without a browser: runs it with a minimal set of hooks whose state survives
 * between renders, and finds its fields in the tree it returns.
 */
export function mountForm(component: () => ReactNode, locale: "pt" | "en") {
  const slots: unknown[] = [];
  let index = 0;
  const hooks: Hooks = {
    useState: (initial: unknown) => {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = typeof initial === "function" ? initial() : initial;
      return [slots[slot], (next: unknown) => void (slots[slot] = typeof next === "function" ? next(slots[slot]) : next)];
    },
    useContext: () => locale,
    useRef: (current: unknown) => ({ current }),
    useEffect: () => undefined,
    useTransition: () => [false, (run: () => void) => run()],
  };

  const render = () => {
    const previous = internals.H;
    internals.H = hooks;
    index = 0;
    try {
      return component();
    } finally {
      internals.H = previous;
    }
  };
  const find = (matches: (element: ReactElement<Props>) => boolean) => {
    const walk = (node: ReactNode): ReactElement<Props>[] => {
      if (Array.isArray(node)) return node.flatMap(walk);
      if (!React.isValidElement<Props>(node)) return [];
      return [...(matches(node) ? [node] : []), ...walk(node.props.children)];
    };
    const found = walk(render());
    if (found.length !== 1) throw new Error(`expected one element, found ${found.length}`);
    return found[0];
  };
  const field = (type: string) => find(({ props }) => props.type === type);

  return {
    /** Picks a file in the file input, and waits for the handler's async work. */
    choose: async (file: File) => {
      (field("file").props.onChange as (event: unknown) => void)({ target: { files: [file], value: "" } });
      await new Promise((resolve) => setTimeout(resolve, 50));
    },
    paste: (type: string, value: string) => (field(type).props.onChange as (event: unknown) => void)({ target: { value } }),
    submit: () => (find((element) => element.type === "form").props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} }),
    /** The HTML of one field, error included when the field shows its own. */
    fieldHtml: (type: string) => renderToStaticMarkup(field(type)),
    /** The text of the form's own alert, outside the fields. */
    alert: () => find(({ props }) => props.role === "alert").props.children,
  };
}
