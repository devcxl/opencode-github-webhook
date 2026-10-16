/** Tiny helpers used to exercise the review pipeline end to end. */
// changed while the plugin was offline
export function divide(a: number, b: number): number {
  return a / b;
}

export function parseCount(value: string | undefined): number {
  return Number(value);
}
