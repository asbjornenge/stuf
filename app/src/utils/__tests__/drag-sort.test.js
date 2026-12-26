import { describe, it, expect } from 'vitest';
import { placeAt } from '../useDragSort.js';

const middles = new Map([['a', 10], ['b', 30], ['c', 50], ['d', 70]]);

describe('placeAt', () => {
  it('puts the dragged item where the pointer is', () => {
    expect(placeAt(['a', 'b', 'c', 'd'], 'a', middles, 60)).toEqual(['b', 'c', 'a', 'd']);
    expect(placeAt(['a', 'b', 'c', 'd'], 'd', middles, 5)).toEqual(['d', 'a', 'b', 'c']);
    expect(placeAt(['a', 'b', 'c', 'd'], 'b', middles, 500)).toEqual(['a', 'c', 'd', 'b']);
  });

  it('stays put until the middle of a neighbour is passed', () => {
    expect(placeAt(['a', 'b', 'c', 'd'], 'b', middles, 49)).toEqual(['a', 'b', 'c', 'd']);
    expect(placeAt(['a', 'b', 'c', 'd'], 'b', middles, 51)).toEqual(['a', 'c', 'b', 'd']);
  });

  it('copes with items that have disappeared', () => {
    expect(placeAt(['a', 'x', 'b'], 'a', middles, 40)).toEqual(['x', 'b', 'a']);
    expect(placeAt(['a'], 'a', middles, 40)).toEqual(['a']);
  });
});
