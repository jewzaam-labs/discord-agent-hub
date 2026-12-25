/** Text from outside (user agents, file names, GitHub titles and statuses) shown in a message: no mentions, markup or control characters. */
export const plain = (s: string, n: number): string =>
  s
    .replace(/[\u0000-\u001f\u007f`<>@*_~|\\[\]()#]/g, ' ')
    .replace(/:\/\//g, ':/ /')
    .trim()
    .slice(0, n);
