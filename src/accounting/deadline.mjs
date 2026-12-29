// A time limit that long work looks at as it goes: `tick` throws once the time
// is up, and whatever was half done is left unwritten.
export class OutOfTime extends Error {}

export const ticker = (deadline) => () => {
  if (Date.now() >= deadline) throw new OutOfTime('out of time');
};
