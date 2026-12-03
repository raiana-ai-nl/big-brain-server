import { describe, expect, it } from 'vitest';
import { MAX_SUBJECT_NAMES, subjectsOf } from '../../src/services/subjects.js';

const holders = (counts: Record<string, number>) => new Map(Object.entries(counts));

describe('subjects for tables', () => {
  it('puts linked names under the name most people have', () => {
    const subject = subjectsOf([['neo4j', 'cypher'], ['cypher', 'graphs']], holders({ neo4j: 3, cypher: 1, graphs: 2, rust: 4 }), new Set());
    expect(Object.fromEntries(subject)).toEqual({ neo4j: 'neo4j', cypher: 'neo4j', graphs: 'neo4j' });
    expect(subject.has('rust')).toBe(false);
  });

  it('names a subject after the table it already has, so newcomers join that table', () => {
    const subject = subjectsOf([['neo4j', 'cypher']], holders({ neo4j: 5, cypher: 1 }), new Set(['cypher']));
    expect(subject.get('neo4j')).toBe('cypher');
  });

  it('never joins two subjects that each have a table', () => {
    const subject = subjectsOf([['neo4j', 'cypher']], holders({ neo4j: 2, cypher: 2 }), new Set(['neo4j', 'cypher']));
    expect(subject.size).toBe(0);
  });

  it('ignores links to names nobody has, and caps a subject', () => {
    expect(subjectsOf([['neo4j', 'gone']], holders({ neo4j: 2 }), new Set()).size).toBe(0);
    const chain = Array.from({ length: 9 }, (_, i) => [`t${i}`, `t${i + 1}`] as [string, string]);
    const subject = subjectsOf(chain, holders(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`t${i}`, 1]))), new Set());
    const sizes = new Map<string, number>();
    for (const name of subject.values()) sizes.set(name, (sizes.get(name) ?? 0) + 1);
    expect(Math.max(...sizes.values())).toBeLessThanOrEqual(MAX_SUBJECT_NAMES);
  });
});
