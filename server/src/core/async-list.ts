/** Sequential by design. Calls may share one transaction or depend on prior writes. */
async function map<T,U>(items: readonly T[], fn: (item:T,index:number) => Promise<U>): Promise<U[]> {
  const result: U[] = [];
  for (const [i,item] of items.entries()) result.push(await fn(item,i));
  return result;
}
export const asyncList = {
  map,
  async flatMap<T,U>(items: readonly T[], fn: (item:T) => Promise<U[]>) { return (await map(items,fn)).flat(); },
  async forEach<T>(items: readonly T[], fn: (item:T,index:number) => Promise<unknown>) { await map(items,fn); },
  async find<T>(items: readonly T[], fn: (item:T) => Promise<boolean>) {
    for (const item of items) if (await fn(item)) return item;
    return undefined;
  },
  async some<T>(items: readonly T[] | undefined, fn: (item:T) => Promise<boolean>) {
    for (const item of items ?? []) if (await fn(item)) return true;
    return false;
  },
  async every<T>(items: readonly T[], fn: (item:T,index:number) => Promise<boolean>) {
    for (const [i,item] of items.entries()) if (!await fn(item,i)) return false;
    return true;
  },
};
