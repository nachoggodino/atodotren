import type { ReactNode } from "react";

export function DataValue({ description, children }: { readonly description: string; readonly children: ReactNode }) {
  return <button aria-haspopup="dialog" className="block w-full cursor-pointer rounded-sm text-inherit focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary hover:underline decoration-dotted underline-offset-2" data-data-help={description} type="button">{children}</button>;
}
